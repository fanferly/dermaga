// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! A pseudo console of Windows itself: kernel32 and nothing beside the program.

/* The command line as the C runtime of the started program takes it apart again. */
#[cfg(any(windows, test))]
fn command_line(program: &str, args: &[&str]) -> String {
    let mut line = format!("\"{program}\"");
    for arg in args {
        line.push(' ');
        if !arg.is_empty() && !arg.contains([' ', '\t', '\n', '\x0b', '"']) {
            line.push_str(arg);
            continue;
        }
        line.push('"');
        let mut backslashes = 0;
        for c in arg.chars() {
            if c == '\\' {
                backslashes += 1;
                continue;
            }
            /* Backslashes count double only in front of a quote. */
            let times = if c == '"' { backslashes * 2 + 1 } else { backslashes };
            line.extend(std::iter::repeat_n('\\', times));
            line.push(c);
            backslashes = 0;
        }
        line.extend(std::iter::repeat_n('\\', backslashes * 2));
        line.push('"');
    }
    line
}

#[cfg(windows)]
pub use system::{spawn, Console, Process, Spawned};

#[cfg(windows)]
mod system {
    use super::command_line;
    use std::ffi::OsString;
    use std::fs::File;
    use std::io::{Error, ErrorKind, Result};
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::path::Path;
    use windows_sys::Win32::Foundation::{HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Console::{ClosePseudoConsole, CreatePseudoConsole, ResizePseudoConsole, COORD, HPCON};
    use windows_sys::Win32::System::Pipes::CreatePipe;
    use windows_sys::Win32::System::Threading::{
        CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess, InitializeProcThreadAttributeList, UpdateProcThreadAttribute,
        WaitForSingleObject, CREATE_UNICODE_ENVIRONMENT, EXTENDED_STARTUPINFO_PRESENT, INFINITE, PROCESS_INFORMATION,
        PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, STARTF_USESTDHANDLES, STARTUPINFOEXW,
    };

    /// Closing it ends what is still attached. The output has to be read meanwhile, or
    /// dropped before this: older Windows waits for it.
    pub struct Console(HPCON);

    impl Console {
        pub fn resize(&self, cols: u16, rows: u16) -> Result<()> {
            // SAFETY: the handle lives as long as this value.
            match unsafe { ResizePseudoConsole(self.0, coord(cols, rows)) } {
                0 => Ok(()),
                code => Err(Error::other(format!("resize failed ({code:#x})"))),
            }
        }
    }

    impl Drop for Console {
        fn drop(&mut self) {
            // SAFETY: closed once.
            unsafe { ClosePseudoConsole(self.0) }
        }
    }

    pub struct Process(OwnedHandle);

    impl Process {
        /// Waits for the program to end and gives its exit code.
        pub fn wait(&self) -> Result<u32> {
            let handle = self.0.as_raw_handle() as HANDLE;
            let mut code = 0;
            // SAFETY: the handle is owned by this value.
            unsafe {
                if WaitForSingleObject(handle, INFINITE) != WAIT_OBJECT_0 || GetExitCodeProcess(handle, &mut code) == 0 {
                    return Err(Error::last_os_error());
                }
            }
            Ok(code)
        }
    }

    pub struct Spawned {
        pub input: File,
        pub output: File,
        pub console: Console,
        pub process: Process,
        pub pid: u32,
    }

    fn coord(cols: u16, rows: u16) -> COORD {
        let fit = |v: u16| v.clamp(1, i16::MAX as u16) as i16;
        COORD { X: fit(cols), Y: fit(rows) }
    }

    fn wide(text: impl AsRef<std::ffi::OsStr>) -> Result<Vec<u16>> {
        let mut out: Vec<u16> = text.as_ref().encode_wide().collect();
        if out.contains(&0) {
            return Err(ErrorKind::InvalidInput.into());
        }
        out.push(0);
        Ok(out)
    }

    fn environment_block(env: &[(OsString, OsString)]) -> Result<Vec<u16>> {
        let mut sorted: Vec<&(OsString, OsString)> = env.iter().collect();
        sorted.sort_by_key(|(k, _)| k.to_string_lossy().to_uppercase());
        let mut block = Vec::new();
        for (key, value) in sorted {
            let mut entry = key.clone();
            entry.push("=");
            entry.push(value);
            block.extend(wide(entry)?);
        }
        if block.is_empty() {
            block.push(0);
        }
        block.push(0);
        Ok(block)
    }

    /* Neither end can be inherited. */
    fn pipe() -> Result<(OwnedHandle, OwnedHandle)> {
        let (mut read, mut write): (HANDLE, HANDLE) = (std::ptr::null_mut(), std::ptr::null_mut());
        // SAFETY: two handles that are ours from here on.
        unsafe {
            if CreatePipe(&mut read, &mut write, std::ptr::null(), 0) == 0 {
                return Err(Error::last_os_error());
            }
            Ok((OwnedHandle::from_raw_handle(read.cast()), OwnedHandle::from_raw_handle(write.cast())))
        }
    }

    /* The list that hands the console to the new process. */
    struct Attributes(Vec<usize>);

    impl Attributes {
        fn new(console: &Console) -> Result<Self> {
            let mut size = 0;
            // SAFETY: the first call only asks for the size; the second fills a buffer of it.
            unsafe {
                InitializeProcThreadAttributeList(std::ptr::null_mut(), 1, 0, &mut size);
                let mut buffer = vec![0usize; size.div_ceil(std::mem::size_of::<usize>())];
                if InitializeProcThreadAttributeList(buffer.as_mut_ptr().cast(), 1, 0, &mut size) == 0 {
                    return Err(Error::last_os_error());
                }
                let mut list = Attributes(buffer);
                /* The handle itself is the value, not a pointer to it. */
                let ok = UpdateProcThreadAttribute(
                    list.pointer(),
                    0,
                    PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize,
                    console.0 as *const core::ffi::c_void,
                    std::mem::size_of::<HPCON>(),
                    std::ptr::null_mut(),
                    std::ptr::null(),
                );
                if ok == 0 {
                    return Err(Error::last_os_error());
                }
                Ok(list)
            }
        }

        fn pointer(&mut self) -> *mut core::ffi::c_void {
            self.0.as_mut_ptr().cast()
        }
    }

    impl Drop for Attributes {
        fn drop(&mut self) {
            // SAFETY: initialised in new().
            unsafe { DeleteProcThreadAttributeList(self.pointer()) }
        }
    }

    /// Starts `file`, a full path, in a new pseudo console. No handle of this program is
    /// passed on.
    pub fn spawn(
        file: &Path,
        args: &[&str],
        cwd: &Path,
        env: &[(OsString, OsString)],
        cols: u16,
        rows: u16,
        flags: u32,
    ) -> Result<Spawned> {
        if !file.is_absolute() {
            return Err(Error::new(ErrorKind::InvalidInput, "not a full path"));
        }
        let program = file.to_str().filter(|p| !p.contains('"')).ok_or(ErrorKind::InvalidInput)?;
        let application = wide(file)?;
        let mut line = wide(command_line(program, args))?;
        let folder = wide(cwd)?;
        let block = environment_block(env)?;

        let (console_reads, input) = pipe()?;
        let (output, console_writes) = pipe()?;
        let mut handle: HPCON = 0;
        // SAFETY: both ends are open; the console takes its own copies of them.
        let made = unsafe {
            CreatePseudoConsole(
                coord(cols, rows),
                console_reads.as_raw_handle().cast(),
                console_writes.as_raw_handle().cast(),
                flags,
                &mut handle,
            )
        };
        if made != 0 {
            return Err(Error::other(format!("no pseudo console ({made:#x})")));
        }
        let console = Console(handle);
        /* Only the console holds them now, so that the output ends when it does. */
        drop((console_reads, console_writes));

        let started = Attributes::new(&console).and_then(|mut attributes| {
            // SAFETY: zero is a valid value of both structures; every pointer outlives the call.
            unsafe {
                let mut startup: STARTUPINFOEXW = std::mem::zeroed();
                startup.StartupInfo.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
                /* Without this, a redirected output of this program would be used instead. */
                startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
                startup.StartupInfo.hStdInput = INVALID_HANDLE_VALUE;
                startup.StartupInfo.hStdOutput = INVALID_HANDLE_VALUE;
                startup.StartupInfo.hStdError = INVALID_HANDLE_VALUE;
                startup.lpAttributeList = attributes.pointer();
                let mut info: PROCESS_INFORMATION = std::mem::zeroed();
                let ok = CreateProcessW(
                    application.as_ptr(),
                    line.as_mut_ptr(),
                    std::ptr::null(),
                    std::ptr::null(),
                    0,
                    EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
                    block.as_ptr().cast(),
                    folder.as_ptr(),
                    &startup.StartupInfo,
                    &mut info,
                );
                if ok == 0 {
                    return Err(Error::last_os_error());
                }
                drop(OwnedHandle::from_raw_handle(info.hThread.cast()));
                Ok((Process(OwnedHandle::from_raw_handle(info.hProcess.cast())), info.dwProcessId))
            }
        });
        match started {
            Ok((process, pid)) => Ok(Spawned { input: input.into(), output: output.into(), console, process, pid }),
            Err(e) => {
                drop(output);
                Err(e)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::command_line;

    #[test]
    fn arguments_are_quoted_as_the_c_runtime_reads_them() {
        assert_eq!(command_line(r"C:\a b\x.exe", &["/K", "chcp 65001 >nul"]), r#""C:\a b\x.exe" /K "chcp 65001 >nul""#);
        assert_eq!(command_line("x", &["", r"a\b", r#"say "hi""#]), r#""x" "" a\b "say \"hi\"""#);
        assert_eq!(command_line("x", &[r"C:\my dir\", r#"a\"b"#]), r#""x" "C:\my dir\\" "a\\\"b""#);
    }
}

// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! Order of names for a person: case does not matter and numbers count as numbers.

use std::cmp::Ordering;

pub fn compare(a: &str, b: &str) -> Ordering {
    let (mut a, mut b) = (a.chars().peekable(), b.chars().peekable());
    loop {
        let (Some(&x), Some(&y)) = (a.peek(), b.peek()) else { return a.peek().is_some().cmp(&b.peek().is_some()) };
        let order = if x.is_ascii_digit() && y.is_ascii_digit() {
            let number = |it: &mut std::iter::Peekable<std::str::Chars>| {
                let digits: String = std::iter::from_fn(|| it.next_if(char::is_ascii_digit)).collect();
                digits.trim_start_matches('0').to_string()
            };
            let (m, n) = (number(&mut a), number(&mut b));
            m.len().cmp(&n.len()).then(m.cmp(&n))
        } else {
            a.next();
            b.next();
            /* Signs come before digits, and digits before letters. */
            let key = |c: char| (c.is_alphanumeric(), c.to_lowercase().next().unwrap_or(c));
            key(x).cmp(&key(y))
        };
        if order != Ordering::Equal {
            return order;
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn numbers_count_as_numbers() {
        let mut names = vec!["b", "A10", "a9", ".hidden", "a1"];
        names.sort_by(|a, b| super::compare(a, b));
        assert_eq!(names, [".hidden", "a1", "a9", "A10", "b"]);
    }
}

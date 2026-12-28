# Contributing

[Bug reports](https://github.com/fanferly/dermaga/issues) and pull requests are welcome. For a security problem, follow [SECURITY.md](SECURITY.md) instead of opening an issue.

## Before a pull request

1. Run `npm test` and `npm run test:ui` (see [README.md](README.md#test)).
2. Add or update tests for what you changed.
3. After changing dependencies, run `npm run notices` and commit `THIRD_PARTY_NOTICES.txt`. New dependencies must have a license that is compatible with GPL-3.0-or-later.

## Rules for the code

- Plain HTML, CSS and JavaScript; no framework and no bundler.
- `src/core` does not load Electron, so that it can be tested with Node.
- The window stays sandboxed. It may only call fixed functions with checked arguments, and never receives a saved password.
- Files from a server or from this PC are never opened or run by the system.
- Interface text is in English.
- Toolbar buttons are icon buttons with a tooltip and an `aria-label`. Add an icon to the list in `scripts/icons.js` and run `npm run icons`.
- Tests never ask the real GitHub API; they use a stand-in on 127.0.0.1.
- New source files start with the same SPDX and copyright lines as the others.

## Data

Code, tests, screenshots and examples use invented data only: names under `example`, `127.0.0.1` and documentation address ranges. Do not commit real host names, user names, keys, passwords or exported connection files.

## License of contributions

By sending a contribution you agree that it is licensed under GPL-3.0-or-later.

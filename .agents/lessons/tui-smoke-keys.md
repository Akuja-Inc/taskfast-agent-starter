# TUI smoke-test keys

- In `src/tui/smoke.test.tsx`, `setup.mockInput.pressKey("escape")` types the word "escape" into the focused input instead of closing it; `pressEscape()` sends the key. (issue #220)

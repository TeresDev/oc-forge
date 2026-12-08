<!--forge
{
  "name": "forge-tdd",
  "description": "Use when implementing or changing behaviour that can be tested — a new function, endpoint, rule, bug fix or edge case. Test-first: write the smallest failing test, see it fail for the right reason, make it pass with the simplest code, then tidy."
}
-->
# Test-first changes

1. **Find the test home.** Locate the existing test file and style for the code you are changing (naming,
   arrange/act/assert, fixtures, builders). New tests must look like their neighbours.
2. **Write one failing test** for the next small piece of behaviour: concrete input, concrete expected output.
   For a bug, the test reproduces the bug.
3. **Run it and watch it fail** — for the *right* reason (an assertion about the behaviour, not a compile error or a
   typo). A test you never saw fail proves nothing.
4. **Make it pass** with the simplest correct code. No extra features.
5. **Run the related tests** to make sure nothing else broke. Then tidy names and duplication with all tests green.
6. Repeat for the next behaviour (error path, boundary, empty input…).

Good tests assert outcomes (returned values, persisted state, HTTP status and body), not implementation details;
they do not sleep, depend on test order, or hit real external services. Never delete, skip or loosen an existing
test to make new code pass — if an existing test is wrong, say so explicitly.

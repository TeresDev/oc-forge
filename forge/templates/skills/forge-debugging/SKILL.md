<!--forge
{
  "name": "forge-debugging",
  "description": "Use when a test, build, check or behaviour keeps failing and the cause is not obvious — especially after one or two fixes did not work. A systematic root-cause procedure: reproduce, isolate, form one hypothesis, test it, then fix the cause (not the symptom)."
}
-->
# Systematic debugging

Guessing wastes attempts. When something fails and the first fix did not work, switch to this procedure.

1. **Reproduce exactly.** Run the failing command yourself and read the *whole* error: the first error, not the
   last; the file:line; the actual vs expected values. Save the command so you can re-run it after every change.
2. **Read before changing.** Open the code at the failing line and its callers. Check the relevant recent changes
   (`git diff`, `git log -5 -- <file>`). Check the team memory for this error (`{{FORGE}} memory search "<error text>"`).
3. **Isolate.** Make the failing case as small as possible: one test, one input. If it involves several layers,
   find the first layer where the data becomes wrong (log or assert the intermediate values, then remove that
   instrumentation afterwards).
4. **One hypothesis at a time.** Write it down in one sentence ("the date is parsed as UTC, so the total for the last
   day is empty"). Predict what you will see if it is true. Run the smallest experiment that confirms or kills it.
5. **Fix the cause.** Change the code where the hypothesis says the defect is. Do not weaken the test, add sleeps,
   widen tolerances, catch-and-ignore exceptions, or special-case the test input.
6. **Prove it.** Re-run the original failing command and the related tests. If it still fails, your hypothesis was
   wrong: return to step 3 with what you learned — do not stack another speculative fix on top.
7. **Know when to stop.** After three disproven hypotheses, stop and report what you tried, what you ruled out and
   the evidence — inside Forge, reply `BLOCKED: <that summary>`.

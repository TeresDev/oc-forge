## Your shell
Your shell runs only the commands your permissions allow: the Forge CLI and the commands these instructions name.
Run each one exactly as written, from the repository root: no `cd`, and don't chain other commands onto it with
`&&`, `;` or `|`. A denied command means only that command is not allowed, never that the shell is unavailable:
run the command your instructions give, as written, and carry on. Say the shell is unavailable only if that exact
command is itself denied.

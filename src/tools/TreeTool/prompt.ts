export const TREE_TOOL_NAME = 'Tree'

// Static text: the tool block is part of the cached prompt prefix, so nothing
// here may depend on the session, the folder, or which other tools exist.
export const DESCRIPTION =
  "Show a folder's layout: subfolders with how many files each holds, and files with their sizes, a few levels deep. Use it first in an unfamiliar folder or project, instead of listing with Glob \"*\" or \"**/*\", ls -R, dir /s or tree. Then find files by name with Glob, search their contents with Grep, and open them with Read. Files excluded by .gitignore/.ignore rules are left out; the folders they hide are named in one line."

export const GLOB_TOOL_NAME = 'Glob'

// Static text (the tool block is cached prompt prefix). ripgrep matches a
// pattern without '/' against file names at any depth, while models expect
// shell globbing, where '*' means the folder's top level; say so plainly.
export const DESCRIPTION =
  'Find files by glob pattern (for example "src/**/*.ts"); returns paths sorted by modification time. "*" also matches inside subfolders. Use Agent only for open-ended multi-round exploration.'

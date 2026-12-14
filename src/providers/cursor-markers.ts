// Prompt markers Cursor writes around the user's text in agent transcripts.
// Kept in a module with no imports and no module state so the work log can
// reuse them without loading the Cursor providers (which capture homedir()).
export const USER_QUERY_OPEN = '<user_query>'
export const USER_QUERY_CLOSE = '</user_query>'

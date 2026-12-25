// The app's one user-visible name, for everything this server says to a person or to the
// AI app (tool descriptions, errors, the sign-in pages' words). The published package is
// built by copying this folder, so the name is baked into it from here. The main repo's
// tests/test_app_name.py holds it to the name Terraform defines (infra/variables.tf).
// `banana-chat-mcp`, `banana-chat-local` and BANANA_CHAT_* are identifiers, not this name.
export const APP_NAME = "Banana Chat";

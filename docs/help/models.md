# AI providers and models

Bots run on the AI provider accounts you connect in Settings > AI providers.
The provider bills you directly; nothing is added to model costs. A connection
belongs to your account, so all your bots use it, and disconnecting it stops
them all at once.

- Subscription sign-ins use a plan you already have, such as Claude or
  ChatGPT, and are kept fresh for you. Some open only in the desktop app.
- API keys bill per use on the provider's own account. Keys are kept in your
  vault and never shown again.
- The first provider you connect sets the model for new bots (Settings >
  General). Each bot can have its own model and thinking effort in its
  settings, or beside Send when "Model in the message box" is on.
- Local models: a server on your own computer (Ollama, LM Studio, llama.cpp or
  vLLM), reached through the desktop app, which has to be open there. Choose
  which of its models bots may use; pick ones that support tool calling. A bot
  on such a model also uses it for its notes, its check of finished work and
  its skill suggestions. Your messages go first, and what had to wait is done
  after a later run. It sends no quick updates, unless you choose a model from a
  provider for them. Preparation with it costs nothing of the allowance. In Auto
  mode such a bot still asks you before each action that needs a review, unless
  you choose a reviewer model from a provider.
- Backup models: when a bot's model does not answer, it carries on with the
  first backup that does, and the chat says so. A message from a chat app gets
  the backup's answer there too. Without one, a failed model stops the bot
  until you step in, and the chat app is told the bot couldn't answer.
- Model for using the computer: while a bot works its computer's screen, it
  runs on this model (one that reads screenshots well), then goes back to its
  own.

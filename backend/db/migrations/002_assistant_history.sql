-- Chat assistant history. One row per conversation, one per message.
-- `owner` says whose it is and is the ONLY way rows are read:
--   user:<citizen id>      a signed-in citizen (follows them across devices)
--   officer:<device id>    an officer's chats on one browser (they contain officer-only data)
--   anon:<device id>       a visitor's chats on one browser
-- Deleting a conversation deletes its messages (it is the person's data, not an audit record).

CREATE TABLE assistant_conversations (
  id          text PRIMARY KEY,
  owner       text NOT NULL,
  title       text NOT NULL,
  lang        text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX assistant_conversations_owner_idx ON assistant_conversations (owner, updated_at DESC);

CREATE TABLE assistant_messages (
  id               bigserial PRIMARY KEY,
  conversation_id  text NOT NULL REFERENCES assistant_conversations (id) ON DELETE CASCADE,
  role             text NOT NULL CHECK (role IN ('user', 'model')),
  text             text NOT NULL,
  citations        jsonb,
  spoken           boolean NOT NULL DEFAULT false,   -- asked by voice
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX assistant_messages_conversation_idx ON assistant_messages (conversation_id, id);

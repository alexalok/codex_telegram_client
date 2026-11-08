export interface User {
  id: number;
  is_bot?: boolean;
  username?: string;
}
export interface Entity {
  type: string;
  offset: number;
  length: number;
  url?: string;
  language?: string;
}
export interface Media {
  file_id: string;
  file_size?: number;
  file_name?: string;
  mime_type?: string;
}
export interface Message {
  message_id: number;
  message_thread_id?: number;
  is_topic_message?: boolean;
  date: number;
  chat: { id: number };
  from?: User;
  text?: string;
  caption?: string;
  entities?: Entity[];
  caption_entities?: Entity[];
  photo?: Media[];
  document?: Media;
  voice?: Media;
  audio?: Media;
  media_group_id?: string;
  reply_to_message?: Partial<Message>;
  forum_topic_created?: { name: string };
  forum_topic_edited?: { name?: string };
  forum_topic_closed?: Record<string, never>;
  forum_topic_reopened?: Record<string, never>;
}
export interface Callback {
  id: string;
  from: User;
  message?: Message;
  data?: string;
}
export interface Update {
  update_id: number;
  message?: Message;
  edited_message?: Message;
  callback_query?: Callback;
}
export function service(message: Message): boolean {
  return !!(
    message.forum_topic_created ||
    message.forum_topic_edited ||
    message.forum_topic_closed ||
    message.forum_topic_reopened
  );
}

export function topicThreadId(message?: Partial<Message>): number {
  return message?.is_topic_message === true
    ? (message.message_thread_id ?? 0)
    : 0;
}

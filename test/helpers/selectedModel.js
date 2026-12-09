// The calls the app's callers made before the ModelClient migration's phase 6, spelled out on the
// clients, so the characterization tests keep their assertions word for word: each goes to the
// selected model (config.llm.backend), or to `target` where the old function took one.
import { clientFor } from '../../src/services/models/index.js';

export const countPromptTokens = (messages, { target } = {}) => clientFor(target).countTokens(messages);
export async function streamChatCompletion(messages, { target, ...opts } = {}) {
  const client = clientFor(target);
  return { response: await client.request(messages, opts), backend: client.kind };
}
export const parseSSEChunks = (response, backend) => clientFor({ kind: backend || 'llama' }).chunks(response);
export const collectChatCompletion = (messages, { target, ...opts } = {}) => clientFor(target).complete(messages, opts);
export const modelSeesImages = ({ target, ...opts } = {}) => clientFor(target).seesImages(opts);

export const toolFormat = (target) => clientFor(target).toolFormat();
export const refreshToolFormat = (opts) => clientFor().refreshToolFormat(opts);
export const toolFormatInfo = () => clientFor().toolFormatInfo();
export const noteProps = (props, now) => clientFor({ kind: 'llama' }).noteProps(props, now);
export const _resetToolFormatForTests = () => clientFor({ kind: 'llama' }).resetProps();

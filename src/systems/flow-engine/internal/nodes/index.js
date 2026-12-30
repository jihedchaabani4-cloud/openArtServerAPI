import { textNode } from "./textNode.js";
import { llmNode } from "./llmNode.js";
import { imageNode } from "./imageNode.js";
import { upscaleNode } from "./upscaleNode.js";
import { preparePromptNode } from "./preparePromptNode.js";
import { resolveMediaNode } from "./resolveMediaNode.js";
import { saveMediaNode } from "./saveMediaNode.js";

export const BUILTIN_NODES = Object.freeze([
  textNode,
  llmNode,
  imageNode,
  upscaleNode,
  preparePromptNode,
  resolveMediaNode,
  saveMediaNode,
]);

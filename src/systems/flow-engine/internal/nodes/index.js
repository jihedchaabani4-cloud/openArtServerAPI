import { textNode } from "./textNode.js";
import { llmNode } from "./llmNode.js";
import { imageNode } from "./imageNode.js";
import { saveMediaNode } from "./saveMediaNode.js";

export const BUILTIN_NODES = Object.freeze([textNode, llmNode, imageNode, saveMediaNode]);

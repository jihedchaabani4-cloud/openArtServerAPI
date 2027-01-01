import { textNode } from "./textNode.js";
import { ifNode } from "./ifNode.js";
import { switchNode } from "./switchNode.js";
import { setNode } from "./setNode.js";
import { mergeNode } from "./mergeNode.js";
import { stopAndErrorNode } from "./stopAndErrorNode.js";
import { filterNode } from "./filterNode.js";
import { splitOutNode } from "./splitOutNode.js";
import { aggregateNode } from "./aggregateNode.js";
import { sortNode } from "./sortNode.js";
import { limitNode } from "./limitNode.js";
import { removeDuplicatesNode } from "./removeDuplicatesNode.js";
import { subflowTriggerNode } from "./subflowTriggerNode.js";
import { executeFlowNode } from "./executeFlowNode.js";
import { loopNode } from "./loopNode.js";
import { modelSchemaNode } from "./modelSchemaNode.js";
import { runModelNode } from "./runModelNode.js";
import { llmNode } from "./llmNode.js";
import { imageNode } from "./imageNode.js";
import { upscaleNode } from "./upscaleNode.js";
import { preparePromptNode } from "./preparePromptNode.js";
import { resolveMediaNode } from "./resolveMediaNode.js";
import { saveMediaNode } from "./saveMediaNode.js";

export const BUILTIN_NODES = Object.freeze([
  textNode,
  ifNode,
  switchNode,
  setNode,
  mergeNode,
  stopAndErrorNode,
  filterNode,
  splitOutNode,
  aggregateNode,
  sortNode,
  limitNode,
  removeDuplicatesNode,
  subflowTriggerNode,
  executeFlowNode,
  loopNode,
  modelSchemaNode,
  runModelNode,
  llmNode,
  imageNode,
  upscaleNode,
  preparePromptNode,
  resolveMediaNode,
  saveMediaNode,
]);

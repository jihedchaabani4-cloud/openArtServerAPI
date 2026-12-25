/**
 * @owns System 4: Media & Storage — Elements
 * ElementAnalysisService.js
 * Standalone AI Vision Analysis & Taste Profile Service.
 * Handles element media retrieval directly from `element_media`, multimodal LLM vision
 * inspection via injected `runModel` port, JSON schema extraction, and `element` persistence.
 * Zero dependency on `public.workflow`, `public.workflow_media`, or `#models/tools`.
 */

import elementRepository from "../db/ElementRepository.js";
import elementMediaRepository from "../db/ElementMediaRepository.js";
import { createLogger } from "#shared";
import { ElementsError, ElementsValidationError } from "../errors.js";

const logger = createLogger("elements:analysis");

const KEYWORD_EXTRACTION_INSTRUCTION = `
CRITICAL OUTPUT REQUIREMENT:
You MUST format your entire response as a valid JSON object strictly matching this schema:
{
  "description": "A 3-5 sentence rich, technical Taste Profile description covering aesthetics, lighting, materials, and composition.",
  "keywords": ["5-10 concise, single/double-word factual visual identity keywords, e.g. oak wood, japanese minimal, pastel, warm lighting, matte finish"]
}
Do NOT include markdown formatting or extra commentary outside the JSON object.
`;

const ELEMENT_TYPE_PROMPTS = {
  character: `You are an elite AI Art Director specializing in character design and visual identity for high-end generative AI pipelines.
Your task: analyze the provided reference images and extract a precise, generative-AI-ready DNA profile and factual keywords for this Character element.
${KEYWORD_EXTRACTION_INSTRUCTION}`,

  object: `You are a senior Product Design Analyst and 3D Art Director specializing in extracting generative-AI-ready material and form profiles from reference imagery.
Your task: deconstruct the provided reference images into a precise DNA profile and factual keywords for this Object / Product element.
${KEYWORD_EXTRACTION_INSTRUCTION}`,

  style: `You are a Visual Language Specialist and Senior Creative Director who decodes aesthetic systems for generative AI pipelines.
Your task: analyze the provided reference images and extract a comprehensive, generative-AI-ready Style DNA profile and factual keywords.
${KEYWORD_EXTRACTION_INSTRUCTION}`,

  font: `You are a Type Director and Brand Identity Specialist with deep expertise in typography systems for both print and digital media.
Your task: analyze the provided reference images and extract a precise, generative-AI-ready typographic DNA profile and factual keywords.
${KEYWORD_EXTRACTION_INSTRUCTION}`,

  logo: `You are a Brand Identity Director and Visual Systems Strategist specializing in logo design and brand mark deconstruction for AI generation pipelines.
Your task: analyze the provided reference images and extract a precise, generative-AI-ready Brand Mark DNA profile and factual keywords.
${KEYWORD_EXTRACTION_INSTRUCTION}`,
};

const DEFAULT_TYPE_PROMPT = `You are an elite AI Art Director analyzing reference images to extract a generative-AI-ready visual DNA profile and factual keywords.
${KEYWORD_EXTRACTION_INSTRUCTION}`;

function isValidHttpUrl(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed.startsWith("http://") || trimmed.startsWith("https://");
}

const DEFAULT_VISION_MODEL = "gemini-3.1-flash-lite";

export class ElementAnalysisService {
  constructor({
    elementRepo = elementRepository,
    elementMediaRepo = elementMediaRepository,
    mediaRepo = null,
    runModel = null,
    executeVisionLLM = null,
  } = {}) {
    this.elementRepo = elementRepo || elementRepository;
    this.elementMediaRepo = elementMediaRepo || elementMediaRepository;
    this.mediaRepo = mediaRepo;
    const resolvedExecutor = runModel || executeVisionLLM || null;
    this.runModel = typeof resolvedExecutor === "function" ? resolvedExecutor : null;
  }

  /**
   * Main entry point: Analyzes reference images using Vision AI (via injected runModel port),
   * updates element description in `public.element`, and returns metadata.
   */
  async analyzeElement({ projectId, elementId, workflowId, imageUrls = [], elementName, elementType, userId = null }) {
    const startTime = Date.now();
    const targetElementId = elementId || workflowId || null;

    logger.info({ projectId, elementId: targetElementId, elementType, userId }, "Starting vision analysis via runModel");

    // 1. Fetch images from `element_media` if not provided in payload
    let resolvedUrls = Array.isArray(imageUrls) && imageUrls.length > 0 ? imageUrls : [];
    let resolvedMode = elementType || "object";
    let canonicalElementId = targetElementId;

    if (resolvedUrls.length === 0 && targetElementId) {
      const context = await this.fetchElementContext(targetElementId);
      resolvedUrls = context.urls;
      if (context.elementId) {
        canonicalElementId = context.elementId;
      }
      if (!elementType && context.elementType) {
        resolvedMode = context.elementType;
      }
    }

    if (resolvedUrls.length === 0) {
      throw new ElementsValidationError(
        "ElementAnalysisService: No reference images found for this element.",
        { field: "imageUrls", context: { projectId, elementId: targetElementId } }
      );
    }

    // 2. Perform Multimodal AI Vision Analysis via injected runModel port
    const { description, keywords } = await this.runVisionLLMAnalysis(resolvedUrls, resolvedMode, userId);

    // 3. Persist updated metadata directly on `public.element`
    if (canonicalElementId) {
      await this.persistElementMetadata(canonicalElementId, { description, keywords });
    }

    const durationMs = Date.now() - startTime;
    logger.info({
      elementId: canonicalElementId,
      elementType: resolvedMode,
      durationMs,
      descriptionLength: description.length,
      keywordsCount: keywords.length,
    }, "Successfully analyzed and saved element metadata");

    return {
      success: true,
      description,
      keywords,
      elementId: canonicalElementId,
      ...(workflowId ? { workflowId } : {}),
      elementType: resolvedMode,
      durationMs,
    };
  }

  /**
   * Legacy wrapper for backward compatibility
   */
  async generateDescription({ elementName, elementType = "object", references = [], userId = null }) {
    const res = await this.analyzeElement({
      imageUrls: references,
      elementName,
      elementType,
      userId,
    });
    return res.description;
  }

  /**
   * Edit / Update Element Metadata directly in `public.element`
   */
  async editElement(elementId, { name, description, keywords, guidelines, tags, element_type }) {
    logger.info({ elementId }, "Editing element");

    const patch = {};
    if (name !== undefined) patch.name = name;
    if (description !== undefined) patch.description = description;
    if (keywords !== undefined) patch.keywords = keywords;
    if (guidelines !== undefined) patch.guidelines = guidelines;
    if (tags !== undefined) patch.tags = tags;
    if (element_type !== undefined) patch.element_type = element_type;

    let updatedElement = null;
    if (this.elementRepo?.update) {
      updatedElement = await this.elementRepo.update(elementId, patch);
    }

    return {
      success: true,
      element: updatedElement || { id: elementId, ...patch },
    };
  }

  /**
   * Helper: Fetches element type & reference media URLs directly from `element` + `element_media`.
   */
  async fetchElementContext(elementId) {
    try {
      const urls = [];
      let elementType = "object";
      let resolvedId = elementId;

      if (elementId) {
        let elem = null;
        if (this.elementRepo?.resolveRecord) {
          elem = await this.elementRepo.resolveRecord(elementId).catch(() => null);
        } else if (this.elementRepo?.findById) {
          elem = await this.elementRepo.findById(elementId).catch(() => null);
        }

        if (elem) {
          resolvedId = elem.id || elementId;
          elementType = elem.element_type || "object";
        }

        const mediaItems = this.elementMediaRepo?.findByElement
          ? await this.elementMediaRepo.findByElement(resolvedId).catch(() => [])
          : [];

        if (Array.isArray(mediaItems)) {
          const sorted = [...mediaItems].sort((a, b) => {
            const aCover = a?.is_cover === true || a?.isCover === true ? 0 : 1;
            const bCover = b?.is_cover === true || b?.isCover === true ? 0 : 1;
            return aCover - bCover;
          });
          for (const item of sorted) {
            let url = item?.url || item?.file_url || null;
            let status = item?.status;
            if (!url && this.mediaRepo?.findById && (item?.media_id || item?.id)) {
              const full = await this.mediaRepo.findById(item.media_id || item.id).catch(() => null);
              url = full?.url || null;
              status = full?.status ?? status;
            }
            if (status && status !== "success") continue;
            if (isValidHttpUrl(url)) {
              urls.push(url.trim());
            }
          }
        }
      }

      return {
        elementId: resolvedId,
        urls: Array.from(new Set(urls)).filter(Boolean),
        elementType,
      };
    } catch (err) {
      logger.warn({ err: err.message }, "fetchElementContext error");
      return { elementId, urls: [], elementType: "object" };
    }
  }

  /**
   * Delegates Vision LLM analysis to injected `runModel` port (fails closed with 501 when unconfigured).
   */
  async runVisionLLMAnalysis(imageUrls, mode, userId = null) {
    if (typeof this.runModel !== "function") {
      throw new ElementsError(
        "VISION_ANALYSIS_UNAVAILABLE",
        "Element vision analysis is not configured in this host environment.",
        {
          type: "OPERATIONAL",
          category: "SERVER_FAULT",
          statusCode: 501,
          retryable: false,
        }
      );
    }

    const systemInstructions = ELEMENT_TYPE_PROMPTS[mode] || DEFAULT_TYPE_PROMPT;
    const promptText = "Analyze the attached reference images and return the requested JSON object matching the schema.";

    const result = await this.runModel({
      modelId: DEFAULT_VISION_MODEL,
      images: imageUrls,
      prompt: promptText,
      systemPrompt: systemInstructions,
      jsonMode: true,
      userId,
    });

    const parsed = result.json || {};
    const description = parsed.description || result.raw || "High quality visual reference element.";
    const keywords = Array.isArray(parsed.keywords) ? parsed.keywords : [];

    return { description, keywords };
  }

  /**
   * Directly updates `public.element` table metadata
   */
  async persistElementMetadata(elementId, { description }) {
    try {
      logger.info({ elementId }, "Persisting metadata for element");

      if (this.elementRepo?.update) {
        const updatedElement = await this.elementRepo.update(elementId, { description });
        logger.info({ elementId, updatedId: updatedElement?.id || "Done" }, "Updated element table");
      }
    } catch (err) {
      logger.error({ err }, "DB persist error");
    }
  }
}

export default ElementAnalysisService;

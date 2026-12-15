import { parseLifeDateFromContent } from "./lifeMemoryDates.js";

const CONTENT_MAX = 32_000;
const REQUEST_OR_QUESTION = /^\s*(?:what|who|where|when|why|how|can|could|should|would|do|does|did|am|is|are|will|have|summari[sz]e|show|tell|list|calculate|total|recall|remember|compare|find|give|create|make|help me)\b/i;

const SECRET_PATTERNS = [
  /\b(?:password|passcode|passphrase|api[ _-]?key|access token|refresh token|secret key|private key)\b\s*(?:is|:|=)\s*\S+/i,
  /\b(?:credit|debit) card\b.{0,40}\b(?:\d[ -]?){12,19}\d\b/i,
  /\b(?:bank account|account number|routing number|sort code|iban|swift)\b.{0,25}\d{4,}/i,
  /\b(?:cvv|security code|pin)\b.{0,12}\d{3,8}\b/i,
  /\b(?:\d[ -]?){11,18}\d\b/
];

export function isSensitiveLifeContent(content) {
  return typeof content === "string" && SECRET_PATTERNS.some((pattern) => pattern.test(content));
}

function isLedgerStatement(content) {
  if (/\b(?:ledger|my (?:daily |weekly |monthly )?(?:expenses?|spending|income|budget)|expenses?|spending|income|salary|wages?|rent|bills?|debt|loan|money owed|cash flow|dalasi|gmd|usd|eur|gbp|ngn|kes|dollars?|euros?|pounds?|naira|shillings?)\b/i.test(content)) return true;
  const financialAction = /\b(?:spent|paid|earned|received|sold|saved|borrowed|lent|owed|repaid|refunded|transferred|donated|bought|purchased)\b/i.test(content);
  const hasCurrencyAmount = /(?:[$€£]\s*\d|\bD\s?\d|\b(?:GMD|USD|EUR|GBP|NGN|KES|CAD|AUD)\s*\d|\b\d[\d,.]*\s*(?:dalasi|dollars?|euros?|pounds?|naira|shillings?)\b)/i.test(content);
  const hasTransactionAmount = /\b(?:spent|paid|earned|received|sold|saved|borrowed|lent|owed|repaid|refunded|transferred|donated|bought|purchased)\s+\d[\d,.]*\b/i.test(content);
  const isDuration = /\b\d+(?:\.\d+)?\s*(?:seconds?|minutes?|hours?|days?|weeks?|months?|years?)\b/i.test(content);
  return financialAction && (hasCurrencyAmount || (hasTransactionAmount && !isDuration));
}

function isPersonalDisclosure(content) {
  return /\b(?:i|i'm|i’m|i am|i've|i’ve|i had|i have|i want|i need|i hope|i feel|i believe|i prefer|my|me|mine|our|we)\b/i.test(content) ||
    isLedgerStatement(content) ||
    /^\s*am\s+(?:a|an|muslim|christian|hindu|jewish|sikh)\b/i.test(content) ||
    /^\s*(?:(?:today|yesterday|this morning|this afternoon|tonight)\s*[:,—-]?\s*)?(?:went|visited|bought|purchased|ate|drank|did|completed|wrote|called|met|worked|cleaned|showered|brushed|bathed|exercised|slept|woke|took|spent|paid|arrived|left|travelled|traveled|prayed|read|studied)\b/i.test(content);
}

function isPersonalStatement(content) {
  return isLedgerStatement(content) ||
    /\bi\s+[a-z][a-z'-]*\b/i.test(content) ||
    /\bmy\s+(?:[\w'-]+\s+){0,4}[\w'-]+\b/i.test(content) ||
    /^\s*(?:(?:today|yesterday|this morning|this afternoon|tonight)\s*[:,—-]?\s*)?(?:went|visited|bought|purchased|ate|drank|did|completed|wrote|called|met|worked|cleaned|showered|brushed|bathed|exercised|slept|woke|took|spent|paid|arrived|left|travelled|traveled|prayed|read|studied)\b/i.test(content) ||
    /^\s*am\s+(?:a|an|muslim|christian|hindu|jewish|sikh)\b/i.test(content);
}

function categoryFor(content) {
  if (isLedgerStatement(content)) return "ledger";
  if (/\b(?:buy|buys|buying|bought|purchase[ds]?|shopping|shop|paid for|spent \w+ on)\b/i.test(content)) return "purchase";
  if (/\b(?:hygiene|shower(?:ed|ing)?|bath(?:ed|ing)?|brush(?:ed|ing)? (?:my )?teeth|floss(?:ed|ing)?|skincare|skin care|groom(?:ed|ing)?|washed my (?:hands|face|body|hair))\b/i.test(content)) return "hygiene";
  if (/\b(?:health|condition|diagnos(?:ed|is)|symptom|medicat(?:ion|ed)|medicine|illness|allerg(?:y|ies)|pain|treatment|doctor|clinic|hospital|pregnan\w*|diabetes|asthma|hypertension|blood pressure|epilepsy|arthritis|depression|anxiety|adhd|migraine|cancer|anemia|sickle cell|hiv)\b/i.test(content)) return "health";
  if (/\b(?:dream|dreaming|hope to|wish to|one day i(?:'d| would))\b/i.test(content)) return "dream";
  if (/\b(?:my goal|i want to|i hope to|i aim to|i plan to achieve)\b/i.test(content)) return "goal";
  if (/\b(?:my plan|i plan to|i am planning to|i intend to|i will)\b/i.test(content)) return "plan";
  if (/\b(?:i prefer|i like|i love|i dislike|i hate)\b/i.test(content)) return "preference";
  if (/\b(?:my values?|i believe|my faith|i am muslim|i'm muslim|i am christian|i'm christian|i am hindu|i'm hindu)\b/i.test(content)) return "value";
  if (/\b(?:i used to|i experienced|i went through|when i was|in my past|i remember when|i did)\b/i.test(content)) return "experience";
  if (/\bspent\s+\d+(?:\.\d+)?\s*(?:seconds?|minutes?|hours?|days?|weeks?|months?|years?)\b/i.test(content)) return "activity";
  if (/^\s*(?:(?:today|yesterday|this morning|this afternoon|tonight)\s*[:,—-]?\s*)?(?:went|visit(?:ed)?|ate|eat|drank|drink|did|do|completed|complete|wrote|write|called|call|met|meet|worked|work|cleaned|clean|exercised|exercise|slept|sleep|woke|wake|took|take|arrived|arrive|left|leave|travelled|traveled|travel|prayed|pray|read|studied|study)\b|\bi\s+(?:went|visit(?:ed)?|ate|eat|drank|drink|did|do|completed|complete|wrote|write|called|call|met|meet|worked|work|cleaned|clean|exercised|exercise|slept|sleep|woke|wake|took|take|arrived|arrive|left|leave|travelled|traveled|travel|prayed|pray|read|studied|study)\b/i.test(content)) return "activity";
  if (/\b(?:i am|i'm|my name|my age|my job|my work|my skill|i work as|i live in|i study)\b/i.test(content)) return "profile";
  return "reflection";
}

export function createAutoLifeMemory(content, dateContext) {
  if (typeof content !== "string") return null;
  const text = content.trim();
  if (text.endsWith("?") || REQUEST_OR_QUESTION.test(text)) return null;
  if (!text || text.length > CONTENT_MAX || isSensitiveLifeContent(text) || !isPersonalDisclosure(text) || !isPersonalStatement(text)) return null;

  const firstSentence = text.replace(/\s+/g, " ").split(/(?<=[.!?])\s+/, 1)[0].replace(/[.!?]+$/, "").trim();
  return {
    title: (firstSentence || "Life note").slice(0, 120),
    content: text,
    category: categoryFor(text),
    occurredAt: parseLifeDateFromContent(text, dateContext),
    tags: []
  };
}
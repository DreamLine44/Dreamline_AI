const PERSONAL_PLANNING_PROMPT = /\b(?:what should i do|what do i do next|what should i do next|what do you think i should do|what will i do|what am i going to do|what have i done|what did i do|what have i been through|plan my life|my (?:life|future|past|history|story|dreams?|goals?|plans?|career|direction)|my future|where am i headed|who am i|help me understand myself|what do you remember about me|based on what you know about me|based on what i(?:'ve| have) told you|help me decide what to do|help me plan my future|next step for me|what is right for me)\b/i;
const PERSONAL_PLANNING_PROMPT_ES = /\b(?:que debo hacer|que deberia hacer|que hare|que he hecho|mi (?:vida|futuro|pasado|historia|sueno|meta|plan|carrera)|planifica mi vida|ayudame a decidir|que sigue para mi)\b/i;
const NON_LIFE_TASK = /\b(?:code|typescript|javascript|python|bug|error|stack trace|function|class|component|css|html|sql|api|compile|build|test suite|pull request)\b/i;
const EXPLICIT_LIFE_CONTEXT = /\b(?:my life|my future|my dreams?|my goals?|my plans?|my career|my direction|my past|my family|my relationship|my values|my personal)\b/i;
const PERSONALIZED_QUESTION = /\b(?:what|who|where|when|why|how|which|should|could|would)\b.{0,100}\b(?:i|me|my|myself|for me)\b/i;
const PERSONALIZED_ADVICE = /\b(?:advise|advice|guide|recommend|suggest|help|plan|decide|choose|improve|manage|handle|achieve|earn|build|start|become|learn|find)\b.{0,80}\b(?:me|my|myself|for me)\b/i;
const PERSONAL_CONTEXT_QUESTION = /\b(?:my (?:(?:daily|weekly|monthly) )?(?:faith|religion|skills?|work|job|career|family|relationship|health|hygiene|goals?|plans?|values?|experience|background|day|week|month|daily life|routine|activities|activity|purchases?|writing|journal|diary|ledger|spending|expenses?|income|budget|salary|wages?|bills?)|for me|about me|myself)\b/i;
const PERSONAL_RECORDS_REQUEST = /\b(?:show|list|summari[sz]e|calculate|total|review|recall|remember)\b.{0,100}\b(?:i (?:bought|spent|earned|did|wrote)|my (?:daily|weekly|monthly|purchase|spending|expense|income|ledger|budget))\b/i;

export function isLifePlanningIntent(content) {
  if (typeof content !== "string") return false;
  const normalized = content.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const explicitPersonalRequest = PERSONAL_PLANNING_PROMPT.test(normalized) ||
    PERSONAL_PLANNING_PROMPT_ES.test(normalized) ||
    PERSONALIZED_QUESTION.test(normalized) ||
    PERSONALIZED_ADVICE.test(normalized) ||
    PERSONAL_CONTEXT_QUESTION.test(normalized) ||
    PERSONAL_RECORDS_REQUEST.test(normalized);
  if (!explicitPersonalRequest) return false;
  return !NON_LIFE_TASK.test(normalized) || EXPLICIT_LIFE_CONTEXT.test(normalized);
}

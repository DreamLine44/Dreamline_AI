const PERSONAL_PLANNING_PROMPT = /\b(?:what should i do|what do i do next|what should i do next|what do you think i should do|what will i do|what am i going to do|what have i done|what did i do|what have i been through|plan my life|my (?:life|future|past|history|story|dreams?|goals?|plans?|career|direction)|my future|where am i headed|who am i|help me understand myself|what do you remember about me|based on what you know about me|based on what i(?:'ve| have) told you|help me decide what to do|help me plan my future|next step for me|what is right for me)\b/i;
const PERSONAL_PLANNING_PROMPT_ES = /\b(?:que debo hacer|que deberia hacer|que hare|que he hecho|mi (?:vida|futuro|pasado|historia|sueno|meta|plan|carrera)|planifica mi vida|ayudame a decidir|que sigue para mi)\b/i;
const NON_LIFE_TASK = /\b(?:code|typescript|javascript|python|bug|error|stack trace|function|class|component|css|html|sql|api|compile|build|test suite|pull request)\b/i;
const EXPLICIT_LIFE_CONTEXT = /\b(?:my life|my future|my dreams?|my goals?|my plans?|my career|my direction|my past|my family|my relationship|my values|my personal)\b/i;

export function isLifePlanningIntent(content) {
  if (typeof content !== "string") return false;
  const normalized = content.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  if (NON_LIFE_TASK.test(normalized) && !EXPLICIT_LIFE_CONTEXT.test(normalized)) return false;
  return PERSONAL_PLANNING_PROMPT.test(normalized) || PERSONAL_PLANNING_PROMPT_ES.test(normalized);
}

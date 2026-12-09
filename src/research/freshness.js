const CURRENT_TIME_LANGUAGE = /\b(?:today|right\s+now|currently|current|latest|most\s+recent|as\s+of|live|real[-\s]time|up[-\s]to[-\s]date|this\s+(?:morning|afternoon|evening)|hoy|ahora(?:\s+mismo)?|actualmente|ultimo|ultima|reciente|en\s+directo|quien(?:\s+esta)?\s+(?:ganando|liderando)|quien\s+gano)\b/i;
const LIVE_SUBJECT_QUESTION = /\b(?:news|headlines?|stock\s+prices?|share\s+prices?|exchange\s+rates?|currency\s+rates?|gold\s+prices?|oil\s+prices?|bitcoin\s+prices?|scores?|traffic|flight\s+status|train\s+status|service\s+status)\b/i;
const CURRENT_AFFAIRS_QUESTION = /\b(?:election|elections|vote\s+count|polls?|eleccion(?:es)?|recuento\s+de\s+votos)\b/i;
const QUESTION_WORD = /\b(?:who|what|when|where|how|result|winner|winning|leading|quien|que|cuando|donde|como|resultado|ganador|ganando|liderando)\b/i;
const GENERAL_ELECTION_EXPLANATION = /\bhow\s+(?:do|does)\s+(?:an?\s+)?(?:election|elections|voting)\s+(?:work|happen|operate)\b|\bcomo\s+funciona(?:n)?\s+(?:(?:una?|las?)\s+)?(?:eleccion(?:es)?|votacion)\b/i;
const CURRENT_OFFICEHOLDER_QUESTION = /\b(?:who\s+is|who's|name\s+of|quien\s+es|nombre\s+del?)\b.*\b(?:president|prime\s+minister|governor|mayor|presidente|presidenta|ministro|ministra|gobernador|gobernadora|alcalde|alcaldesa)\b/i;
const FOLLOW_UP_RESULTS_QUESTION = /\b(?:what(?:'s|\s+is|\s+are)?|what\s+about|how\s+about|and|who\s+won|que\s+hay\s+de|y|quien\s+gano)\b.{0,50}\b(?:results?|resultados?)\b/i;
const LOCAL_ENVIRONMENT_QUESTION = /\b(?:around\s+me|near\s+me|nearby|what(?:'s|\s+is)\s+happening\s+(?:around|near)|nearest\s+(?:hospital|pharmacy|restaurant|clinic|fuel\s+station)|(?:restaurants?|hospitals?|pharmacies|events?)\s+(?:nearby|near\s+me|around\s+me)|cerca\s+de\s+mi|alrededor\s+de\s+mi|mas\s+cercan[oa](?:\s+de\s+mi)?|que\s+hay\s+cerca)\b/i;
const LOCATION_AREA_QUESTION = /\b(?:where\s+am\s+i(?:\s+(?:right\s+)?now)?|what(?:'s|\s+is)\s+my\s+location|donde\s+estoy(?:\s+ahora)?|cual\s+es\s+mi\s+ubicacion|donde\s+me\s+encuentro)\b/i;
const LOCAL_WEATHER_QUESTION = /\b(?:weather|rain(?:ing)?|temperature|conditions?|tiempo|clima|llueve|lloviendo|temperatura|condiciones)\b.{0,40}\b(?:here|near\s+me|around\s+me|where\s+i\s+am|aqui|cerca\s+de\s+mi|donde\s+estoy)\b|\b(?:is\s+it|will\s+it\s+be)\s+rain(?:ing)?\s+(?:here|near\s+me|where\s+i\s+am)\b|\b(?:what(?:'s|\s+is)|how(?:'s|\s+is))\s+(?:the\s+)?weather(?:\s+like)?\b|\b(?:que|como)\s+tiempo\s+hace(?:\s+(?:aqui|cerca\s+de\s+mi))?\b|\b(?:va\s+a\s+llover|llueve)\s+(?:aqui|cerca\s+de\s+mi)\b/i;
const WEATHER_QUESTION = /\b(?:weather|rain(?:ing)?|temperature|conditions?|tiempo|clima|llueve|lloviendo|temperatura|condiciones)\b/i;
const EXPLICIT_WEATHER_LOCATION = /\b(?:weather|rain(?:ing)?|temperature|conditions?|tiempo|clima|llueve|lloviendo|temperatura|condiciones)\b.{0,50}\b(?:in|for|en|para)\s+(?:(?:the|el|la)\s+)?(?!my\b|our\b|this\b|that\b|area\b|location\b|city\b|town\b|zona\b|ubicacion\b|aqui\b|here\b|near\b)[a-z][a-z'-]{2,}\b/i;
const EXPLICIT_WEB_SEARCH_REQUEST = /\b(?:search\s+(?:(?:the\s+)?(?:web|internet|online)|for)|look\s+up(?:\s+online)?|check\s+online|find\s+(?:the\s+)?(?:latest|current|recent|sources?|citations?)|find\s+out\s+about|verify\s+(?:the\s+)?(?:latest|current|recent)|fact[- ]check|busca(?:r)?\s+(?:en\s+)?(?:la\s+)?(?:web|internet|online)|busca(?:r)?\s+(?:las?\s+)?(?:ultimas?|recientes?)|investiga(?:r)?|verifica(?:r)?)\b|\b(?:include|give|provide|show|cite|find)\b.{0,50}\b(?:sources?|citations?|references?|links?)\b|\b(?:research|investigate)\s+(?:this|the|a|an|about|into)\b/i;

function normalizeText(value) {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

function hasExplicitWeatherLocation(text) {
  return WEATHER_QUESTION.test(text) && EXPLICIT_WEATHER_LOCATION.test(text);
}

export function requiresFreshResearch(value) {
  if (typeof value !== "string") return false;
  const text = normalizeText(value);
  if (
    hasExplicitWeatherLocation(text) ||
    CURRENT_TIME_LANGUAGE.test(text) ||
    LIVE_SUBJECT_QUESTION.test(text) ||
    CURRENT_OFFICEHOLDER_QUESTION.test(text) ||
    FOLLOW_UP_RESULTS_QUESTION.test(text) ||
    LOCAL_ENVIRONMENT_QUESTION.test(text) ||
    requestedNearbyCategory(text) !== null
  ) return true;
  return CURRENT_AFFAIRS_QUESTION.test(text) &&
    QUESTION_WORD.test(text) &&
    !GENERAL_ELECTION_EXPLANATION.test(text);
}

export function requiresLocationContext(value) {
  if (typeof value !== "string") return false;
  const text = normalizeText(value);
  return LOCAL_ENVIRONMENT_QUESTION.test(text) ||
    LOCATION_AREA_QUESTION.test(text) ||
    (LOCAL_WEATHER_QUESTION.test(text) && !hasExplicitWeatherLocation(text)) ||
    requestedNearbyCategory(text) !== null;
}

export function requiresLocationArea(value) {
  return typeof value === "string" && LOCATION_AREA_QUESTION.test(normalizeText(value));
}

export function requestedNearbyCategory(value) {
  if (typeof value !== "string") return null;
  const words = normalizeText(value).match(/[a-z]+/g) ?? [];
  if (!words.some((word) => ["nearest", "closest", "nearby", "cercano", "cercana", "cercanos", "cercanas"].includes(word)) &&
      !(words.includes("near") && words.includes("me")) &&
      !(words.includes("around") && words.includes("me")) &&
      !(words.includes("cerca") && words.includes("de") && words.includes("mi")) &&
      !(words.includes("mas") && words.some((word) => ["cercano", "cercana"].includes(word)))) return null;
  if (words.some((word) => ["hospital", "hospitals"].includes(word))) return "hospitals";
  if (words.some((word) => ["pharmacy", "pharmacies", "farmacia", "farmacias"].includes(word))) return "pharmacy";
  if (words.some((word) => ["restaurant", "restaurants", "cafe", "cafes", "restaurante", "restaurantes", "cafeteria"].includes(word))) return "food";
  if (words.some((word) => ["grocery", "supermarket", "supermarkets", "supermercado", "supermercados"].includes(word))) return "groceries";
  if (words.some((word) => ["fuel", "gas", "gasoline", "petrol", "diesel", "gasolina", "gasolinera", "gasolineras"].includes(word))) return "fuel";
  if (words.some((word) => ["clinic", "clinics", "clinica", "clinicas"].includes(word))) return "healthcare";
  if (words.some((word) => ["hotel", "hotels", "hoteles"].includes(word))) return "hotels";
  if (words.some((word) => ["bank", "banks", "banco", "bancos"].includes(word))) return "banks";
  if (words.some((word) => ["atm", "atms", "cajero", "cajeros"].includes(word))) return "atms";
  if (words.some((word) => ["park", "parks", "parque", "parques"].includes(word))) return "parks";
  if ((words.includes("bus") && words.includes("station")) || (words.includes("estacion") && words.includes("autobus"))) return "transit";
  if ((words.includes("post") && words.includes("office")) || (words.includes("oficina") && words.includes("correos"))) return "post_offices";
  return null;
}

export function requiresLocalWeather(value) {
  if (typeof value !== "string") return false;
  const text = normalizeText(value);
  return LOCAL_WEATHER_QUESTION.test(text) && !hasExplicitWeatherLocation(text);
}

export function shouldUseWebSearch(value) {
  return requiresFreshResearch(value) ||
    (typeof value === "string" && EXPLICIT_WEB_SEARCH_REQUEST.test(normalizeText(value)));
}

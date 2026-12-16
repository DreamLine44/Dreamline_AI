const CURRENT_TIME_LANGUAGE = /\b(?:today|right\s+now|currently|current|latest|most\s+recent|as\s+of|live|real[-\s]time|up[-\s]to[-\s]date|this\s+(?:morning|afternoon|evening)|hoy|ahora(?:\s+mismo)?|actualmente|ultimo|ultima|reciente|en\s+directo|quien(?:\s+esta)?\s+(?:ganando|liderando)|quien\s+gano)\b/i;
const LIVE_SUBJECT_QUESTION = /\b(?:news|headlines?|stock\s+prices?|share\s+prices?|exchange\s+rates?|currency\s+rates?|gold\s+prices?|oil\s+prices?|bitcoin\s+prices?|scores?|traffic|flight\s+status|train\s+status|service\s+status)\b/i;
const CURRENT_AFFAIRS_QUESTION = /\b(?:election|elections|vote\s+count|polls?|eleccion(?:es)?|recuento\s+de\s+votos)\b/i;
const QUESTION_WORD = /\b(?:who|what|when|where|how|result|winner|winning|leading|quien|que|cuando|donde|como|resultado|ganador|ganando|liderando)\b/i;
const GENERAL_ELECTION_EXPLANATION = /\bhow\s+(?:do|does)\s+(?:an?\s+)?(?:election|elections|voting)\s+(?:work|happen|operate)\b|\bcomo\s+funciona(?:n)?\s+(?:(?:una?|las?)\s+)?(?:eleccion(?:es)?|votacion)\b/i;
const CURRENT_OFFICEHOLDER_QUESTION = /\b(?:who\s+is|who's|name\s+of|quien\s+es|nombre\s+del?)\b.*\b(?:president|prime\s+minister|governor|mayor|presidente|presidenta|ministro|ministra|gobernador|gobernadora|alcalde|alcaldesa)\b/i;
const FOLLOW_UP_RESULTS_QUESTION = /\b(?:what(?:'s|\s+is|\s+are)?|what\s+about|how\s+about|and|who\s+won|que\s+hay\s+de|y|quien\s+gano)\b.{0,50}\b(?:results?|resultados?)\b/i;
const LOCAL_ENVIRONMENT_QUESTION = /\b(?:around\s+me|near\s+me|nearby|near\s+(?:my\s+)?(?:current\s+)?(?:location|position)|around\s+(?:my\s+)?(?:current\s+)?(?:location|position)|near\s+here|around\s+here|near\s+where\s+i\s+am|around\s+where\s+i\s+am|close\s+to\s+(?:me|where\s+i\s+am)|in\s+my\s+(?:area|vicinity)|what(?:'s|\s+is)\s+happening\s+(?:around|near)|nearest\s+(?:hospital|pharmacy|restaurant|clinic|fuel\s+station)|(?:restaurants?|hospitals?|pharmacies|events?)\s+(?:nearby|near\s+me|around\s+me)|cerca\s+de\s+mi|alrededor\s+de\s+mi|mas\s+cercan[oa](?:\s+de\s+mi)?|que\s+hay\s+cerca|por\s+aqui|aqui\s+cerca|cerca\s+de\s+aqui|cerca\s+de\s+donde\s+estoy)\b/i;
const LOCATION_AREA_QUESTION = /\b(?:where\s+am\s+i(?:\s+(?:right\s+)?now)?|what(?:'s|\s+is)\s+my\s+location|donde\s+estoy(?:\s+ahora)?|cual\s+es\s+mi\s+ubicacion|donde\s+me\s+encuentro)\b/i;
const DEVICE_MOVEMENT_QUESTION = /\b(?:am\s+i\s+(?:moving|stationary|walking|running|traveling|travelling|in\s+(?:a\s+)?vehicle)|is\s+my\s+(?:device|phone)\s+moving|have\s+i\s+(?:moved|been\s+moving)|did\s+i\s+move|how\s+fast\s+am\s+i\s+(?:moving|going)|what(?:'s|\s+is)\s+my\s+(?:current\s+)?speed|my\s+(?:movement|speed)|which\s+direction\s+am\s+i\s+(?:facing|heading)|what\s+direction\s+am\s+i\s+facing|am\s+i\s+going\s+(?:somewhere|anywhere)|me\s+estoy\s+moviendo|estoy\s+en\s+movimiento|a\s+que\s+velocidad\s+voy|hacia\s+donde\s+estoy\s+mirando)\b/i;
const GENERIC_NEARBY_PLACES_QUESTION = /\b(?:places?|business(?:es)?|shops?|stores?|landmarks?|services?|locations?|lugares?|sitios?|negocios?|tiendas?|servicios?|locales?|puntos?\s+de\s+interes)\b/i;
const LOCAL_PROXIMITY_CUE = /\b(?:nearest|closest|nearby|near\s+(?:me|here|where\s+i\s+am|my\s+(?:current\s+)?(?:location|position))|around\s+(?:me|here|where\s+i\s+am|my\s+(?:current\s+)?(?:location|position))|close\s+to\s+(?:me|where\s+i\s+am)|in\s+my\s+(?:area|vicinity)|cerca\s+de\s+mi|alrededor\s+de\s+mi|mas\s+cercan[oa](?:\s+de\s+mi)?|cerca\s+de\s+aqui|aqui\s+cerca|por\s+aqui|cerca\s+de\s+donde\s+estoy)\b/i;
const LOCAL_WEATHER_QUESTION = /\b(?:weather|rain(?:ing)?|temperature|conditions?|tiempo|clima|llueve|lloviendo|temperatura|condiciones)\b.{0,40}\b(?:here|near\s+me|around\s+me|where\s+i\s+am|aqui|cerca\s+de\s+mi|donde\s+estoy)\b|\b(?:is\s+it|will\s+it\s+be)\s+rain(?:ing)?\s+(?:here|near\s+me|where\s+i\s+am)\b|\b(?:what(?:'s|\s+is)|how(?:'s|\s+is))\s+(?:the\s+)?weather(?:\s+like)?\b|\b(?:que|como)\s+tiempo\s+hace(?:\s+(?:aqui|cerca\s+de\s+mi))?\b|\b(?:va\s+a\s+llover|llueve)\s+(?:aqui|cerca\s+de\s+mi)\b/i;
const WEATHER_QUESTION = /\b(?:weather|rain(?:ing)?|temperature|conditions?|tiempo|clima|llueve|lloviendo|temperatura|condiciones)\b/i;
const EXPLICIT_WEATHER_LOCATION = /\b(?:weather|rain(?:ing)?|temperature|conditions?|tiempo|clima|llueve|lloviendo|temperatura|condiciones)\b.{0,50}\b(?:in|for|en|para)\s+(?:(?:the|el|la)\s+)?(?!my\b|our\b|this\b|that\b|area\b|location\b|city\b|town\b|zona\b|ubicacion\b|aqui\b|here\b|near\b)[a-z][a-z'-]{2,}\b/i;
const EXPLICIT_WEB_SEARCH_REQUEST = /\b(?:search\s+(?:(?:the\s+)?(?:web|internet|online)|for)|look\s+up(?:\s+online)?|check\s+online|find\s+(?:the\s+)?(?:latest|current|recent|sources?|citations?)|find\s+out\s+about|verify\s+(?:the\s+)?(?:latest|current|recent)|fact[- ]check|busca(?:r)?\s+(?:en\s+)?(?:la\s+)?(?:web|internet|online)|busca(?:r)?\s+(?:las?\s+)?(?:ultimas?|recientes?)|investiga(?:r)?|verifica(?:r)?)\b|\b(?:include|give|provide|show|cite|find)\b.{0,50}\b(?:sources?|citations?|references?|links?)\b|\b(?:research|investigate)\s+(?:this|the|a|an|about|into)\b/i;
const LIVE_PLACE_INFORMATION_QUESTION = /\b(?:find|search(?:\s+for)?|look\s+up|check|verify|locate|research)\b.{0,100}\b(?:address|place|business|restaurant|shop|store|hotel|clinic|hospital|pharmacy|landmark|opening\s+hours?|phone\s+number|contact\s+details?)\b|\b(?:address|opening\s+hours?|phone\s+number|contact\s+details?)\b.{0,80}\b(?:for|of)\b|\b(?:is|are)\b.{0,80}\b(?:open\s+(?:now|today)|currently\s+open|located\s+at)\b/i;
const LOCAL_DIRECTORY_QUERY = /\b(?:business(?:es)?|companies|company|employers?|fuel\s+stations?|gas\s+stations?|petrol\s+stations?|hospitals?|clinics?|buildings?|hotels?|pharmacies?|supermarkets?|groceries|schools?|universit(?:y|ies)|factories?|offices?|landmarks?|facilities|services?|empresas?|negocios?|gasolineras?|estaciones\s+de\s+servicio|hospitales?|clinicas?|edificios?|hoteles?|farmacias?|supermercados?|escuelas?|universidad(?:es)?|oficinas?|servicios?)\b.{0,80}\b(?:in|near|around|within|en|cerca\s+de|alrededor\s+de)\s+(?:(?:the|a|an|el|la|los|las)\s+)?[a-z]/i;
const JOB_LISTING_QUERY = /\b(?:who\s+is\s+hiring|companies?\s+(?:are\s+)?hiring|(?:find|search\s+for|show|list|what|which|any)\b.{0,60}\b(?:jobs?|vacancies|openings|open\s+positions|employment\s+opportunities|empleos?|trabajos?|vacantes)|(?:jobs?|vacancies|openings|open\s+positions|empleos?|trabajos?|vacantes)\b.{0,60}\b(?:in|near|around|en|cerca\s+de)\s+[a-z])\b/i;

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
    LIVE_PLACE_INFORMATION_QUESTION.test(text) ||
    LOCAL_DIRECTORY_QUERY.test(text) ||
    JOB_LISTING_QUERY.test(text) ||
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
    DEVICE_MOVEMENT_QUESTION.test(text) ||
    (LOCAL_WEATHER_QUESTION.test(text) && !hasExplicitWeatherLocation(text)) ||
    requestedNearbyCategory(text) !== null;
}

export function requiresDeviceMovementContext(value) {
  return typeof value === "string" && DEVICE_MOVEMENT_QUESTION.test(normalizeText(value));
}

export function requiresLocationArea(value) {
  return typeof value === "string" && LOCATION_AREA_QUESTION.test(normalizeText(value));
}

export function requestedNearbyCategory(value) {
  if (typeof value !== "string") return null;
  const text = normalizeText(value);
  const words = text.match(/[a-z]+/g) ?? [];
  if (!LOCAL_PROXIMITY_CUE.test(text)) return null;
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
  if (
    GENERIC_NEARBY_PLACES_QUESTION.test(text) ||
    (/\bwhat(?:'s|\s+is)?\s+(?:around|near|nearby)\b/i.test(text) && !/\bwhat(?:'s|\s+is)?\s+happening\b/i.test(text)) ||
    (/\bque\s+hay\s+(?:cerca|alrededor|por\s+aqui)\b/i.test(text))
  ) return "places";
  return null;
}

export function requiresLocalWeather(value) {
  if (typeof value !== "string") return false;
  const text = normalizeText(value);
  return LOCAL_WEATHER_QUESTION.test(text) && !hasExplicitWeatherLocation(text);
}

export function shouldUseWebSearch(value) {
  return requiresFreshResearch(value) ||
    (typeof value === "string" && (
      EXPLICIT_WEB_SEARCH_REQUEST.test(normalizeText(value)) ||
      LIVE_PLACE_INFORMATION_QUESTION.test(normalizeText(value))
    ));
}

import type { AlertEvent, AlertParams, AlertType } from '../store';
import type { Priority } from '../analysis/drivers';

// ---------------------------------------------------------------------------
// Alert wording in English, Hindi and Kannada.
//
// Field staff often don't read English. Each alert event carries
// language-neutral `params` (hectares, %, fire count…), and these templates
// turn them into short sentences for text messages and voice calls.
//
// ⚠️ The Hindi and Kannada strings should be reviewed by a native speaker
// before real deployment: GET /api/alerts/preview?lang=kn shows every one.
// ---------------------------------------------------------------------------

export const LANGUAGES = ['en', 'hi', 'kn'] as const;
export type Lang = (typeof LANGUAGES)[number];

export const LANGUAGE_NAMES: Record<Lang, string> = { en: 'English', hi: 'हिन्दी', kn: 'ಕನ್ನಡ' };

export function parseLang(v: unknown): Lang | null {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return (LANGUAGES as readonly string[]).includes(s) ? (s as Lang) : null;
}

/**
 * Language for one channel: ALERT_LANGUAGE_<CHANNEL> (e.g. ALERT_LANGUAGE_VOICE=kn),
 * else ALERT_LANGUAGE, else English. Unknown codes fall back to English.
 */
export function channelLanguage(channel: string, env: NodeJS.ProcessEnv = process.env): Lang {
  const specific = env[`ALERT_LANGUAGE_${channel.toUpperCase()}`];
  const raw = specific ?? env.ALERT_LANGUAGE;
  const lang = parseLang(raw);
  if (raw && !lang) console.warn(`[Alerts] Unknown alert language "${raw}" for ${channel}; using English. Use one of: ${LANGUAGES.join(', ')}`);
  return lang ?? 'en';
}

type P = AlertParams;
type Template = (p: P) => { title: string; body: string };

/** Formats a number for speech/text: at most one decimal, no trailing ".0". */
export const num = (v: unknown) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v ?? '');
  return (Math.round(n * 10) / 10).toString();
};

interface Strings {
  severity: Record<Priority, string>;
  priority: string;
  test: string;
  /** Header label for forest-simulator alerts. Always contains "[SIMULATION]" so a forwarded message is unmistakable. */
  simulation: string;
  /** Line for areas an Autopilot district run found ("Found by Autopilot in Bellary, Karnataka"). */
  autopilot: (where: string) => string;
  /** Line naming the other alerts of the same scan. */
  also: (titles: string) => string;
  location: string;
  report: string;
  /** Spoken parts of a voice call. */
  voice: {
    intro: string;
    testIntro: string;
    /** Said first on a forest-simulator call. */
    simIntro: string;
    /** Said after the intro for an Autopilot find. */
    autopilot: (where: string) => string;
    priority: (sev: string) => string;
    location: (lat: string, lng: string) => string;
    detailsByMessage: string;
    detailsOnDashboard: string;
    repeat: string;
    end: string;
  };
  templates: Record<AlertType, Template>;
}

const EN: Strings = {
  severity: { critical: 'critical', high: 'high', medium: 'medium', low: 'low' },
  priority: 'Priority',
  test: 'TEST',
  simulation: '[SIMULATION]',
  autopilot: (where) => `🤖 Found by Autopilot in ${where}`,
  also: (titles) => `Also flagged in this scan: ${titles}`,
  location: 'Location',
  report: 'Report',
  voice: {
    intro: 'Hello. This is an automated alert from VanRakshak forest monitoring.',
    testIntro: 'Hello. This is a test alert from VanRakshak forest monitoring. No action is needed.',
    simIntro: 'Hello. This is a simulation from the VanRakshak forest simulator, not a real alert. No one needs to go to the forest.',
    autopilot: (where) => `Found by Autopilot, which watches the whole of ${where}.`,
    priority: (sev) => `Priority: ${sev}.`,
    location: (lat, lng) => `Location: latitude ${lat}, longitude ${lng}.`,
    detailsByMessage: 'A map link has been sent to you by message.',
    detailsOnDashboard: 'Full details are on the VanRakshak dashboard.',
    repeat: 'Repeating the message.',
    end: 'Thank you.',
  },
  templates: {
    active_deforestation: (p) => ({ title: `Active deforestation at ${p.where}`,
      body: `Cleared area grew in every period: ${num(p.haT60)}, then ${num(p.haT30)}, now ${num(p.haT0)} hectares.` }),
    growth: (p) => ({ title: `Clearing grew ${num(p.pct)} percent at ${p.where}`,
      body: `Forest loss rose from ${num(p.fromHa)} to ${num(p.toHa)} hectares since the last scan.` }),
    new_clearing_confirmed: (p) => ({ title: `New clearing confirmed at ${p.where}`,
      body: 'Clearing was seen on two scans in a row.' }),
    mining: (p) => ({ title: `Mining expansion at ${p.where}`,
      body: `Satellite images show new excavation or mining over about ${num(p.ha)} hectares.` }),
    industrial: (p) => ({ title: `Industrial or construction expansion at ${p.where}`,
      body: `New construction or industrial land over about ${num(p.ha)} hectares.` }),
    fire: (p) => ({ title: `Fire detected near ${p.where}`,
      body: `${num(p.count)} NASA fire hotspots within ${num(p.radiusKm)} kilometres; the nearest is ${num(p.nearestKm)} kilometres away.` }),
    recent_clearing: (p) => ({ title: `Fresh clearing in the last ${num(p.days)} days at ${p.where}`,
      body: `${num(p.ha)} hectares of forest were lost between two satellite passes. Cutting may still be going on.` }),
    radar_loss: (p) => ({ title: `Radar shows forest loss at ${p.where}`,
      body: `Despite cloud cover, Sentinel-1 radar shows about ${num(p.ha)} hectares of forest loss.` }),
    likely_illegal: (p) => ({ title: `Likely illegal clearing at ${p.where}`,
      body: 'Clearing is inside a restricted zone or outside an approved boundary, and no permission is on file.' }),
    protected_area: (p) => ({ title: `Forest loss inside protected area ${p.pa}`,
      body: `Forest has been lost inside the protected area ${p.pa}. Please inspect immediately.` }),
    field_check: (p) => ({ title: `Field check requested at ${p.where}`,
      body: `An officer has asked for this spot to be checked on the ground.${p.note ? ` Note: ${p.note}` : ''}` }),
  },
};

const HI: Strings = {
  severity: { critical: 'अति गंभीर', high: 'उच्च', medium: 'मध्यम', low: 'निम्न' },
  priority: 'प्राथमिकता',
  test: 'परीक्षण',
  simulation: '[SIMULATION] अभ्यास',
  autopilot: (where) => `🤖 Autopilot ने ${where} की निगरानी में पाया`,
  also: (titles) => `इसी स्कैन में यह भी मिला: ${titles}`,
  location: 'स्थान',
  report: 'रिपोर्ट',
  voice: {
    intro: 'नमस्कार। यह VanRakshak वन निगरानी की ओर से एक स्वचालित चेतावनी है।',
    testIntro: 'नमस्कार। यह VanRakshak वन निगरानी की ओर से एक परीक्षण चेतावनी है। कोई कार्रवाई आवश्यक नहीं है।',
    simIntro: 'नमस्कार। यह VanRakshak वन सिम्युलेटर का एक अभ्यास है, असली चेतावनी नहीं। किसी को जंगल जाने की आवश्यकता नहीं है।',
    autopilot: (where) => `यह Autopilot ने पाया, जो पूरे ${where} की निगरानी करता है।`,
    priority: (sev) => `प्राथमिकता: ${sev}।`,
    location: (lat, lng) => `स्थान: अक्षांश ${lat}, देशांतर ${lng}।`,
    detailsByMessage: 'नक्शे का लिंक आपको संदेश द्वारा भेजा गया है।',
    detailsOnDashboard: 'पूरी जानकारी VanRakshak डैशबोर्ड पर उपलब्ध है।',
    repeat: 'संदेश दोबारा सुनाया जा रहा है।',
    end: 'धन्यवाद।',
  },
  templates: {
    active_deforestation: (p) => ({ title: `सक्रिय वन कटाई — ${p.where}`,
      body: `हर अवधि में साफ़ किया गया क्षेत्र बढ़ा: पहले ${num(p.haT60)}, फिर ${num(p.haT30)}, अब ${num(p.haT0)} हेक्टेयर।` }),
    growth: (p) => ({ title: `कटाई ${num(p.pct)} प्रतिशत बढ़ी — ${p.where}`,
      body: `पिछले स्कैन के बाद वन हानि ${num(p.fromHa)} से बढ़कर ${num(p.toHa)} हेक्टेयर हो गई है।` }),
    new_clearing_confirmed: (p) => ({ title: `नई कटाई की पुष्टि — ${p.where}`,
      body: 'लगातार दो स्कैन में कटाई दिखाई दी है।' }),
    mining: (p) => ({ title: `खनन का विस्तार — ${p.where}`,
      body: `उपग्रह चित्रों में लगभग ${num(p.ha)} हेक्टेयर में नई खुदाई या खनन दिखाई दिया है।` }),
    industrial: (p) => ({ title: `औद्योगिक या निर्माण विस्तार — ${p.where}`,
      body: `लगभग ${num(p.ha)} हेक्टेयर में नया निर्माण या औद्योगिक क्षेत्र दिखाई दिया है।` }),
    fire: (p) => ({ title: `आग का पता चला — ${p.where} के पास`,
      body: `${num(p.radiusKm)} किलोमीटर के भीतर NASA के ${num(p.count)} आग बिंदु मिले हैं; सबसे नज़दीकी ${num(p.nearestKm)} किलोमीटर दूर है।` }),
    recent_clearing: (p) => ({ title: `पिछले ${num(p.days)} दिनों में ताज़ा कटाई — ${p.where}`,
      body: `दो उपग्रह चित्रों के बीच ${num(p.ha)} हेक्टेयर वन नष्ट हुआ है। कटाई अभी भी जारी हो सकती है।` }),
    radar_loss: (p) => ({ title: `रडार से वन हानि का पता चला — ${p.where}`,
      body: `बादलों के बावजूद Sentinel-1 रडार ने लगभग ${num(p.ha)} हेक्टेयर वन हानि दिखाई है।` }),
    likely_illegal: (p) => ({ title: `संभावित अवैध कटाई — ${p.where}`,
      body: 'कटाई प्रतिबंधित क्षेत्र में या स्वीकृत सीमा के बाहर हुई है, और कोई अनुमति दर्ज नहीं है।' }),
    protected_area: (p) => ({ title: `संरक्षित क्षेत्र के अंदर वन हानि — ${p.pa}`,
      body: `संरक्षित क्षेत्र ${p.pa} के अंदर वन नष्ट हुआ है। कृपया तुरंत जाँच करें।` }),
    field_check: (p) => ({ title: `ज़मीनी जाँच का अनुरोध — ${p.where}`,
      body: `एक अधिकारी ने इस स्थान की ज़मीनी जाँच का अनुरोध किया है।${p.note ? ` टिप्पणी: ${p.note}` : ''}` }),
  },
};

const KN: Strings = {
  severity: { critical: 'ಅತಿ ತುರ್ತು', high: 'ಹೆಚ್ಚು', medium: 'ಮಧ್ಯಮ', low: 'ಕಡಿಮೆ' },
  priority: 'ಆದ್ಯತೆ',
  test: 'ಪರೀಕ್ಷೆ',
  simulation: '[SIMULATION] ಅಭ್ಯಾಸ',
  autopilot: (where) => `🤖 Autopilot ${where} ಮೇಲ್ವಿಚಾರಣೆಯಲ್ಲಿ ಪತ್ತೆಹಚ್ಚಿದೆ`,
  also: (titles) => `ಇದೇ ಸ್ಕ್ಯಾನ್‌ನಲ್ಲಿ ಇವೂ ಕಂಡುಬಂದಿವೆ: ${titles}`,
  location: 'ಸ್ಥಳ',
  report: 'ವರದಿ',
  voice: {
    intro: 'ನಮಸ್ಕಾರ. ಇದು VanRakshak ಅರಣ್ಯ ಮೇಲ್ವಿಚಾರಣೆಯಿಂದ ಬಂದ ಸ್ವಯಂಚಾಲಿತ ಎಚ್ಚರಿಕೆ.',
    testIntro: 'ನಮಸ್ಕಾರ. ಇದು VanRakshak ಅರಣ್ಯ ಮೇಲ್ವಿಚಾರಣೆಯಿಂದ ಬಂದ ಪರೀಕ್ಷಾ ಎಚ್ಚರಿಕೆ. ಯಾವುದೇ ಕ್ರಮದ ಅಗತ್ಯವಿಲ್ಲ.',
    simIntro: 'ನಮಸ್ಕಾರ. ಇದು VanRakshak ಅರಣ್ಯ ಸಿಮ್ಯುಲೇಟರ್‌ನ ಅಭ್ಯಾಸ, ನಿಜವಾದ ಎಚ್ಚರಿಕೆ ಅಲ್ಲ. ಯಾರೂ ಅರಣ್ಯಕ್ಕೆ ಹೋಗುವ ಅಗತ್ಯವಿಲ್ಲ.',
    autopilot: (where) => `ಇದನ್ನು ಸಂಪೂರ್ಣ ${where} ಅನ್ನು ಗಮನಿಸುವ Autopilot ಪತ್ತೆಹಚ್ಚಿದೆ.`,
    priority: (sev) => `ಆದ್ಯತೆ: ${sev}.`,
    location: (lat, lng) => `ಸ್ಥಳ: ಅಕ್ಷಾಂಶ ${lat}, ರೇಖಾಂಶ ${lng}.`,
    detailsByMessage: 'ನಕ್ಷೆಯ ಲಿಂಕ್ ಅನ್ನು ನಿಮಗೆ ಸಂದೇಶದ ಮೂಲಕ ಕಳುಹಿಸಲಾಗಿದೆ.',
    detailsOnDashboard: 'ಪೂರ್ಣ ವಿವರಗಳು VanRakshak ಡ್ಯಾಶ್‌ಬೋರ್ಡ್‌ನಲ್ಲಿ ಲಭ್ಯವಿವೆ.',
    repeat: 'ಸಂದೇಶವನ್ನು ಮತ್ತೊಮ್ಮೆ ಕೇಳಿಸಲಾಗುತ್ತಿದೆ.',
    end: 'ಧನ್ಯವಾದಗಳು.',
  },
  templates: {
    active_deforestation: (p) => ({ title: `ಸಕ್ರಿಯ ಅರಣ್ಯನಾಶ — ${p.where}`,
      body: `ಪ್ರತಿ ಅವಧಿಯಲ್ಲೂ ತೆರವುಗೊಂಡ ಪ್ರದೇಶ ಹೆಚ್ಚಾಗಿದೆ: ಮೊದಲು ${num(p.haT60)}, ನಂತರ ${num(p.haT30)}, ಈಗ ${num(p.haT0)} ಹೆಕ್ಟೇರ್.` }),
    growth: (p) => ({ title: `ತೆರವು ${num(p.pct)} ಶೇಕಡಾ ಹೆಚ್ಚಾಗಿದೆ — ${p.where}`,
      body: `ಹಿಂದಿನ ಸ್ಕ್ಯಾನ್‌ನಿಂದ ಅರಣ್ಯ ನಷ್ಟ ${num(p.fromHa)} ರಿಂದ ${num(p.toHa)} ಹೆಕ್ಟೇರ್‌ಗೆ ಏರಿದೆ.` }),
    new_clearing_confirmed: (p) => ({ title: `ಹೊಸ ತೆರವು ದೃಢಪಟ್ಟಿದೆ — ${p.where}`,
      body: 'ಸತತ ಎರಡು ಸ್ಕ್ಯಾನ್‌ಗಳಲ್ಲಿ ತೆರವು ಕಂಡುಬಂದಿದೆ.' }),
    mining: (p) => ({ title: `ಗಣಿಗಾರಿಕೆ ವಿಸ್ತರಣೆ — ${p.where}`,
      body: `ಉಪಗ್ರಹ ಚಿತ್ರಗಳಲ್ಲಿ ಸುಮಾರು ${num(p.ha)} ಹೆಕ್ಟೇರ್‌ನಲ್ಲಿ ಹೊಸ ಅಗೆತ ಅಥವಾ ಗಣಿಗಾರಿಕೆ ಕಂಡುಬಂದಿದೆ.` }),
    industrial: (p) => ({ title: `ಕೈಗಾರಿಕಾ ಅಥವಾ ನಿರ್ಮಾಣ ವಿಸ್ತರಣೆ — ${p.where}`,
      body: `ಸುಮಾರು ${num(p.ha)} ಹೆಕ್ಟೇರ್‌ನಲ್ಲಿ ಹೊಸ ನಿರ್ಮಾಣ ಅಥವಾ ಕೈಗಾರಿಕಾ ಪ್ರದೇಶ ಕಂಡುಬಂದಿದೆ.` }),
    fire: (p) => ({ title: `${p.where} ಬಳಿ ಬೆಂಕಿ ಪತ್ತೆಯಾಗಿದೆ`,
      body: `${num(p.radiusKm)} ಕಿಲೋಮೀಟರ್ ಒಳಗೆ NASA ${num(p.count)} ಬೆಂಕಿ ಬಿಂದುಗಳನ್ನು ಗುರುತಿಸಿದೆ; ಅತಿ ಹತ್ತಿರದ ಬಿಂದು ${num(p.nearestKm)} ಕಿಲೋಮೀಟರ್ ದೂರದಲ್ಲಿದೆ.` }),
    recent_clearing: (p) => ({ title: `ಕಳೆದ ${num(p.days)} ದಿನಗಳಲ್ಲಿ ಹೊಸ ತೆರವು — ${p.where}`,
      body: `ಎರಡು ಉಪಗ್ರಹ ಚಿತ್ರಗಳ ನಡುವೆ ${num(p.ha)} ಹೆಕ್ಟೇರ್ ಅರಣ್ಯ ನಷ್ಟವಾಗಿದೆ. ಕಡಿತ ಇನ್ನೂ ನಡೆಯುತ್ತಿರಬಹುದು.` }),
    radar_loss: (p) => ({ title: `ರಾಡಾರ್‌ನಲ್ಲಿ ಅರಣ್ಯ ನಷ್ಟ ಪತ್ತೆ — ${p.where}`,
      body: `ಮೋಡಗಳಿದ್ದರೂ Sentinel-1 ರಾಡಾರ್ ಸುಮಾರು ${num(p.ha)} ಹೆಕ್ಟೇರ್ ಅರಣ್ಯ ನಷ್ಟವನ್ನು ತೋರಿಸಿದೆ.` }),
    likely_illegal: (p) => ({ title: `ಸಂಭಾವ್ಯ ಅಕ್ರಮ ತೆರವು — ${p.where}`,
      body: 'ನಿರ್ಬಂಧಿತ ವಲಯದಲ್ಲಿ ಅಥವಾ ಅನುಮೋದಿತ ಗಡಿಯ ಹೊರಗೆ ತೆರವು ನಡೆದಿದೆ; ಯಾವುದೇ ಅನುಮತಿ ದಾಖಲಾಗಿಲ್ಲ.' }),
    protected_area: (p) => ({ title: `ಸಂರಕ್ಷಿತ ಪ್ರದೇಶದೊಳಗೆ ಅರಣ್ಯ ನಷ್ಟ — ${p.pa}`,
      body: `ಸಂರಕ್ಷಿತ ಪ್ರದೇಶ ${p.pa} ಒಳಗೆ ಅರಣ್ಯ ನಷ್ಟವಾಗಿದೆ. ದಯವಿಟ್ಟು ತಕ್ಷಣ ಪರಿಶೀಲಿಸಿ.` }),
    field_check: (p) => ({ title: `ಸ್ಥಳ ಪರಿಶೀಲನೆಗೆ ವಿನಂತಿ — ${p.where}`,
      body: `ಈ ಸ್ಥಳವನ್ನು ಖುದ್ದಾಗಿ ಪರಿಶೀಲಿಸಲು ಅಧಿಕಾರಿಯೊಬ್ಬರು ವಿನಂತಿಸಿದ್ದಾರೆ.${p.note ? ` ಟಿಪ್ಪಣಿ: ${p.note}` : ''}` }),
  },
};

export const STRINGS: Record<Lang, Strings> = { en: EN, hi: HI, kn: KN };

export interface LocalizedAlert {
  lang: Lang;
  /** Severity word in the target language. */
  severity: string;
  /** "Priority" label in the target language. */
  priorityLabel: string;
  title: string;
  body: string;
  /** True when a template was used; false = fell back to the English title/message. */
  translated: boolean;
}

/** Title + body for one alert in `lang`. Falls back to the event's English text if params are missing. */
export function localize(e: AlertEvent, lang: Lang): LocalizedAlert {
  const s = STRINGS[lang];
  const template = s.templates[e.type];
  const base = { lang, severity: s.severity[e.severity] ?? e.severity, priorityLabel: s.priority };
  if (lang !== 'en' && template && e.params && e.params.where != null) {
    const { title, body } = template(e.params);
    return { ...base, title, body, translated: true };
  }
  return { ...base, title: e.title, body: e.message, translated: false };
}

/** Max length of one spoken pass; Twilio allows 4000 characters of TwiML in total. */
export const MAX_VOICE_SCRIPT = 1500;

/**
 * What the voice call says. Uses the spoken template even in English: the
 * English text message contains symbols (km², →, URLs) that read badly aloud.
 */
/** "Also flagged in this scan: Protected area loss; Fresh clearing", in the channel's language. */
export function alsoLine(e: AlertEvent, lang: Lang): string {
  const titles = (e.also ?? []).map((c) => localize({ ...e, ...c, also: undefined } as AlertEvent, lang).title);
  return STRINGS[lang].also(titles.join('; '));
}

export function voiceScript(e: AlertEvent, lang: Lang, opts: { detailsByMessage?: boolean } = {}): string {
  const s = STRINGS[lang];
  const template = s.templates[e.type];
  const spoken = template && e.params && e.params.where != null
    ? template(e.params)
    : { title: e.title, body: e.message };
  if (lang === 'hi') return hindiVoiceScript(e, spoken, opts);
  const parts = [
    e.test ? s.voice.testIntro : e.simulation ? s.voice.simIntro : s.voice.intro,
    ...(typeof e.params?.autopilot === 'string' ? [s.voice.autopilot(e.params.autopilot)] : []),
    s.voice.priority(s.severity[e.severity] ?? e.severity),
    spoken.title + '.',
    spoken.body,
    ...(e.also?.length ? [`${alsoLine(e, lang)}.`] : []),
    s.voice.location(e.coords.lat.toFixed(4), e.coords.lng.toFixed(4)),
    opts.detailsByMessage ? s.voice.detailsByMessage : s.voice.detailsOnDashboard,
  ];
  const script = parts.join(' ').replace(/\s+/g, ' ').trim();
  return script.length > MAX_VOICE_SCRIPT ? script.slice(0, MAX_VOICE_SCRIPT - 1) + '…' : script;
}

/** "11.0831" → "1, 1, दशमलव, 0, 8, 3, 1": one digit at a time, with pauses, so a ranger can write it down. */
export function slowNumberHi(v: number, decimals = 4): string {
  const [int, frac = ''] = Math.abs(v).toFixed(decimals).split('.');
  return [...(v < 0 ? ['ऋण'] : []), ...int.split(''), 'दशमलव', ...frac.split('')].join(', ');
}

/**
 * Hindi call: the place name and the coordinates come early and slowly, and are
 * said a second time before the end; the description is shortened if needed so
 * the location is never cut off.
 */
function hindiVoiceScript(e: AlertEvent, spoken: { title: string; body: string }, opts: { detailsByMessage?: boolean }): string {
  const s = STRINGS.hi;
  const place = typeof e.params?.where === 'string' && e.params.where ? e.params.where : e.name;
  const where = [
    ...(place ? [`जगह: ${place}।`] : []),
    `अक्षांश: ${slowNumberHi(e.coords.lat)}।`,
    `देशांतर: ${slowNumberHi(e.coords.lng)}।`,
  ].join(' ');
  const head = [
    e.test ? s.voice.testIntro : e.simulation ? s.voice.simIntro : s.voice.intro,
    ...(typeof e.params?.autopilot === 'string' ? [s.voice.autopilot(e.params.autopilot)] : []),
    s.voice.priority(s.severity[e.severity] ?? e.severity),
    `${spoken.title}।`,
    where,
  ].join(' ');
  const tail = [`फिर से सुनिए, ${where}`, opts.detailsByMessage ? s.voice.detailsByMessage : s.voice.detailsOnDashboard].join(' ');
  let body = [spoken.body, ...(e.also?.length ? [`${alsoLine(e, 'hi')}।`] : [])].join(' ');
  const room = MAX_VOICE_SCRIPT - head.length - tail.length - 2;
  if (body.length > room) body = room > 20 ? `${body.slice(0, room - 1)}…` : '';
  return [head, body, tail].join(' ').replace(/\s+/g, ' ').trim();
}

/** A realistic sample event per alert type, for the preview endpoint and test alerts. */
export function sampleEvent(type: AlertType = 'likely_illegal', now = new Date()): AlertEvent {
  const where = 'Sandur, Karnataka';
  const params: Record<AlertType, P> = {
    active_deforestation: { haT60: 2.1, haT30: 3.4, haT0: 5.2 },
    growth: { pct: 18, fromHa: 4.4, toHa: 5.2 },
    new_clearing_confirmed: { prevDate: '2026-11-20', date: '2026-11-30' },
    mining: { ha: 3.8 },
    industrial: { ha: 1.6 },
    fire: { count: 3, radiusKm: 10, nearestKm: 2.4 },
    recent_clearing: { days: 10, ha: 1.2 },
    radar_loss: { ha: 2.7 },
    likely_illegal: { ha: 3.8 },
    protected_area: { pa: 'Kudremukh National Park' },
    field_check: { note: 'Truck tracks reported near the eastern ridge' },
  };
  const p: P = { where, ...params[type] };
  const en = EN.templates[type](p);
  return {
    id: `test_${type}_${now.getTime()}`,
    aoi_id: 'aoi_test',
    type,
    severity: type === 'protected_area' ? 'critical' : 'high',
    title: en.title,
    message: en.body,
    coords: { lat: 15.0942, lng: 76.5464 },
    name: 'Sandur',
    dedupKey: `test:${type}:${now.getTime()}`,
    createdAt: now.toISOString(),
    params: p,
    test: true,
  };
}

/** Every template rendered in one language — for a native speaker to review. */
export function previewAll(lang: Lang) {
  return (Object.keys(EN.templates) as AlertType[]).map((type) => {
    const e = sampleEvent(type);
    const loc = localize(e, lang);
    return { type, title: loc.title, body: loc.body, voice: voiceScript({ ...e, test: false }, lang, { detailsByMessage: true }) };
  });
}

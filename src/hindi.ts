// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Names, addresses and field labels written in Devanagari (Hindi, and much of Marathi and Nepali).
 *
 * The other rules look for capital letters and English labels, and Hindi has neither. Here the cues
 * are its own: a label ("पिता का नाम:"), a title ("श्रीमती"), a known surname or first name, or a house
 * number with a street word. Labels are also given in English to the number rules, so an account
 * number after "खाता संख्या" is found by the same rule as one after "Account number". What no rule knows
 * is left to the local model (decision.ts), which is not asked about everyday words (isHindiCommon).
 */

/** A Devanagari letter, vowel sign or joiner: not the danda (।), which ends a sentence, nor a digit */
const LETTER = "\\u0900-\\u0963\\u0970-\\u097F\\u200c\\u200d";
const HINDI = /[ऀ-ॣ०-ॿ]/;
const HINDI_LETTER = new RegExp(`[${LETTER}]`);
const WORD = new RegExp(`[${LETTER}]+`, "g");

export const hasHindi = (text: string): boolean => HINDI.test(text);
/** Mostly Devanagari ("7/B, आदर्श कॉलोनी" too): a value to give a Devanagari stand-in */
export const isHindi = (text: string): boolean => (text.match(WORD) ?? []).join("").length > (text.match(/[A-Za-z]/g) ?? []).length;

/** One spelling for what is written more than one way: मरीज़ / मरीज, पाँच / पांच */
const norm = (w: string): string => w.normalize("NFD").replace(/[़‌‍]/g, "").replace(/ँ/g, "ं");
const words = (list: string): Set<string> => new Set(norm(list).split(/\s+/).filter(Boolean));

/** Devanagari digits as 0-9, one for one: positions in the text don't move */
export const asciiDigits = (text: string): string => text.replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 0x966));
export const hindiDigits = (text: string): string => text.replace(/[0-9]/g, (d) => String.fromCharCode(0x966 + Number(d)));

/** Does a span stop in the middle of a Devanagari word ("राम" in "रामपुर")? */
export function insideHindiWord(text: string, start: number, end: number): boolean {
  const joins = (a: string | undefined, b: string | undefined) => a !== undefined && b !== undefined && HINDI_LETTER.test(a) && HINDI_LETTER.test(b);
  return joins(text[start - 1], text[start]) || joins(text[end - 1], text[end]);
}

// Field labels as the number rules know them, longest first
const ENGLISH_LABELS: Array<[RegExp, string]> = (
  [
    ["जन्म\\s*(?:की\\s*)?(?:तिथि|तारीख|दिनांक)", "date of birth"],
    ["ड्राइविंग\\s*लाइसेंस|चालक\\s*अनुज्ञप्ति|लाइसेंस", "licence"],
    ["खाता|खाते|अकाउंट", "account"],
    ["(?:मेरा|मेरे|उनका|उनके|उसका|आपका|हमारा|अपना)\\s+(?:नंबर|नम्बर)", "phone number"],
    ["मोबाइल|टेलीफोन|फोन|दूरभाष|संपर्क|सम्पर्क|व्हाट्सएप", "phone"],
    ["आधार", "aadhaar"],
    ["पैन", "pan"],
    ["पासपोर्ट", "passport"],
    ["मतदाता", "voter"],
    ["पॉलिसी|बीमा", "policy"],
    ["सदस्यता|सदस्य", "member"],
    ["मरीज|रोगी", "patient"],
    ["यूपीआई", "upi"],
    ["आईएफएससी", "ifsc"],
    ["सीवीवी", "cvv"],
    ["वाहन|गाड़ी", "vehicle"],
    ["पिन\\s*कोड|पिनकोड|पिन", "pin code"],
    ["आयु|उम्र", "age"],
    ["संख्या|नंबर|नम्बर|क्रमांक|नं\\.?|सं\\.?|आईडी", "number"]
  ] as Array<[string, string]>
).map(([rx, en]) => [new RegExp(`(?<![${LETTER}])(?:${norm(rx)})(?![${LETTER}])`, "g"), en]);

/** The text with its Hindi field labels in English, for the rules that look at what stands before a number */
export function englishLabels(text: string): string {
  if (!HINDI.test(text)) return text;
  return ENGLISH_LABELS.reduce((t, [rx, en]) => t.replace(rx, en), norm(text));
}

// Who a field is about: what follows the label is a name
const PERSON_LABELS = words(
  "ग्राहक रोगी मरीज आवेदक आवेदिका खाताधारक प्रेषक प्राप्तकर्ता पिता माता पति पत्नी पुत्र पुत्री चिकित्सक डॉक्टर कर्मचारी छात्र छात्रा विक्रेता क्रेता खरीदार " +
    "किरायेदार मालिक स्वामी अभिभावक संरक्षक नामांकित नामिती लाभार्थी गवाह साक्षी प्रबंधक अध्यक्ष सचिव यात्री शिक्षक अध्यापक वकील अधिवक्ता धारक सदस्य बीमाधारक हस्ताक्षरकर्ता"
);
/** "बैंक का नाम": the name of a thing */
const THINGS = words(
  "बैंक शाखा कंपनी कम्पनी दवा दवाई शहर गांव जिले जिला राज्य देश फाइल उत्पाद विद्यालय स्कूल कॉलेज संस्था संस्थान विभाग अस्पताल दुकान फर्म परियोजना योजना पुस्तक किताब " +
    "फिल्म गाने सड़क स्थान जगह वस्तु सामान बीमारी रोग कोर्स पाठ्यक्रम विषय परीक्षा पद होटल ट्रेन स्टेशन ऐप वेबसाइट दल पार्टी डाकघर थाने थाना तहसील मॉडल ब्रांड"
);
const WHOSE = words("मेरा मेरे उनका उनके आपका आपके हमारे तुम्हारा");
const TITLES = words("श्री श्रीमती सुश्री कुमारी डॉ डा डॉक्टर प्रो प्रोफेसर पंडित मिस्टर मिसेज स्वर्गीय एडवोकेट");
const SURNAMES = words(
  "शर्मा वर्मा गुप्ता सिंह यादव मिश्रा मिश्र तिवारी त्रिपाठी पांडेय पाण्डेय पांडे पाण्डे दुबे द्विवेदी चतुर्वेदी चौबे शुक्ला शुक्ल अग्रवाल अग्रहरि बंसल गोयल गर्ग मित्तल जिंदल सिंघल " +
    "सिंघानिया जैन शाह मेहता पटेल देसाई जोशी भट्ट भट्टाचार्य पंड्या पंडया त्रिवेदी दवे व्यास राठौर राठौड़ चौहान चौधरी सोलंकी परमार ठाकुर राजपूत शेखावत तोमर सिसोदिया भदौरिया कुशवाहा मौर्य " +
    "निषाद प्रजापति विश्वकर्मा सोनी सोनार कश्यप श्रीवास्तव सक्सेना माथुर भटनागर निगम अस्थाना कुलश्रेष्ठ खरे खन्ना कपूर मल्होत्रा चोपड़ा अरोड़ा आहूजा भाटिया सेठी सेठ तलवार धवन बत्रा गुलाटी कोहली " +
    "बेदी गिल संधू सिद्धू ढिल्लों ग्रेवाल बराड़ सूद सहगल नैयर नायर मेनन पिल्लई अय्यर अय्यंगर रेड्डी नायडू राव कामत हेगड़े शेट्टी भंडारी बिष्ट रावत नेगी पंत उप्रेती नौटियाल जोशी थापा गुरुंग तमांग " +
    "बनर्जी मुखर्जी चटर्जी घोष बोस दत्ता दत्त सरकार मंडल विश्वास चक्रवर्ती सेनगुप्ता दासगुप्ता कुलकर्णी देशपांडे देशमुख पाटिल पाटील शिंदे पवार जाधव गायकवाड़ कदम मोरे चव्हाण भोसले सावंत राणे " +
    "गोखले फडके आप्टे कांबले साठे खान अंसारी कुरैशी सिद्दीकी शेख पठान मलिक हुसैन अहमद अली खातून बेगम रिजवी नकवी जाफरी फारूकी हाशमी मीणा मीना गुर्जर जाट जाटव वाल्मीकि पासवान मांझी महतो मुंडा " +
    "सोरेन मरांडी टुडू ओझा झा सिन्हा प्रसाद कुमार देवी कौर लाल बाजपेयी वाजपेयी दीक्षित अवस्थी उपाध्याय पाठक पुरोहित आचार्य गोस्वामी भारद्वाज वशिष्ठ कौशिक गौतम"
);
/** Surnames that are also everyday words, or too short to stand alone: a name only beside another name word */
const WEAK = words("सिंह सरकार विश्वास प्रसाद कुमार देवी लाल कदम मोरे शाह सेठ राव झा गिल दत्त मंडल निगम खरे आचार्य पाठक सूद गौतम व्यास");
/** Surnames that mostly mean something else ("केंद्र सरकार"): only after a first name the list knows, a label or a title */
const WORD_SURNAMES = words("सरकार विश्वास प्रसाद लाल कदम मोरे सेठ मंडल निगम खरे आचार्य");
const FIRST_NAMES = words(
  "सुनीता अनीता गीता सीता रीता मीता कविता सविता संगीता ललिता सरिता अंकिता नमिता निकिता श्वेता नीता बबीता सुमित्रा मीरा मीना रीना टीना नीना वीणा रेखा सुरेखा शिखा राधा सुधा अनुराधा शारदा वर्षा मनीषा " +
    "निशा दिशा ईशा नेहा स्नेहा प्रिया सुप्रिया रिया दीया माया छाया जया विजया अनन्या तान्या सोनिया प्रियंका मोनिका राधिका अंबिका दीपिका कृतिका मल्लिका अंजलि गीतांजलि सोनाली रूपाली वैशाली दीपाली पायल " +
    "काजल सोनल कोमल शीतल मीनल कमला विमला निर्मला शकुंतला उर्मिला सुशीला शर्मिला शीला लीला मंजू अंजू संजू रंजू मधु रेणु वंदना अर्चना कल्पना रंजना साधना कंचन सुमन पूनम नीलम सरोज पद्मा रमा उमा " +
    "सीमा गरिमा महिमा फातिमा आयशा शबाना रुखसाना नसरीन यास्मीन जरीना सलमा नाजिया रुबीना मेघना भावना ऋतु ऋचा पल्लवी वैष्णवी जाह्नवी तन्वी मानसी रजनी नंदिनी कामिनी रोहिणी यामिनी सावित्री गायत्री " +
    "रमेश सुरेश महेश दिनेश राजेश मुकेश राकेश नरेश गणेश योगेश नीलेश मितेश हितेश जितेश रितेश अखिलेश कमलेश उमेश लोकेश मंगेश राहुल रोहित मोहित अमित सुमित ललित अजीत रंजीत इंद्रजीत अनिल सुनील " +
    "निखिल कपिल साहिल अखिल संजय अजय धनंजय मनोज सरोज पंकज नीरज धीरज सूरज विनोद प्रमोद आमोद विकास आकाश प्रशांत निशांत सुशांत हेमंत जयंत वसंत अनंत अरुण वरुण तरुण करण अर्जुन नकुल सचिन नितिन विपिन " +
    "जतिन मोहन सोहन रोहन मदन गगन पवन चेतन केतन मदनलाल रामलाल श्यामलाल रवि कवींद्र रवींद्र राजेंद्र महेंद्र सुरेंद्र नरेंद्र जितेंद्र वीरेंद्र धर्मेंद्र योगेंद्र देवेंद्र शैलेंद्र भूपेंद्र राजेन्द्र महेन्द्र सुरेन्द्र " +
    "नरेन्द्र जितेन्द्र वीरेन्द्र धर्मेन्द्र योगेन्द्र देवेन्द्र शैलेन्द्र रवीन्द्र विवेक अभिषेक अभिनव वैभव सौरभ गौरव पुनीत विनीत नवीन प्रवीण प्रवीन संदीप प्रदीप कुलदीप जगदीप मनदीप हरदीप आदित्य " +
    "अमन चमन रमन विशाल कुणाल गोपाल जगदीश हरीश गिरीश सतीश मनीष आशीष शिरीष हर्ष उत्कर्ष आर्यन अरविंद गोविंद मुकुंद आनंद विवेकानंद कार्तिक ऋषभ ऋतिक हृतिक शुभम शिवम सत्यम सलमान इमरान अरमान फरहान " +
    "रिजवान इरफान आसिफ आरिफ यूसुफ अब्दुल मोहम्मद मुहम्मद अकबर जावेद नावेद वसीम नसीम करीम रहीम सलीम कासिम फिरोज शाहरुख जसप्रीत हरप्रीत मनप्रीत गुरप्रीत सिमरन बलविंदर परमिंदर हरजिंदर भारती मालती"
);
/** First names that are also everyday words: a name only before a surname */
const WEAK_FIRST = words("रेखा सूरज आकाश विकास आनंद गगन पवन माया छाया वर्षा कल्पना भावना साधना कोमल शीतल सीमा गरिमा महिमा मधु अमन चमन दिशा निशा सुमन कंचन काजल वंदना अनंत वसंत ऋतु सरोज शिखा विवेक वैभव गौरव हर्ष उत्कर्ष रमन लीला करण रवि विशाल सुधा");

/** Everyday words and what forms, letters and bills print: nobody's name */
const COMMON = words(
  // grammar
  "का के की को में से पर ने तक और या एवं तथा व अथवा कि जो सो तो ही भी न ना नहीं मत हां जी है हैं हूं हो था थे थी थीं होगा होगी होंगे होंगी हुआ हुई हुए होता होती होते होना रहा रही रहे गया गई गए गयी गये जाता जाती जाते " +
    "मैं मैंने मुझे मुझको मुझसे मेरा मेरी मेरे हम हमने हमें हमारा हमारी हमारे तुम तुम्हें तुम्हारा तुम्हारी तुम्हारे तू तेरा आप आपने आपको आपका आपकी आपके आपसे यह ये इस इसे इसका इसकी इसके इसमें इन इन्हें इनका इनकी इनके " +
    "वह वे वो उस उसे उसने उसका उसकी उसके उसमें उन उन्हें उन्होंने उनका उनकी उनके अपना अपनी अपने स्वयं खुद कौन किस किसे किसका किसकी किसके किसी कोई कुछ क्या क्यों कब कहां कैसे कैसा कैसी कितना कितने कितनी जब तब अब जहां वहां यहां " +
    "जैसे जैसा जैसी वैसे ऐसे ऐसा ऐसी यदि अगर लेकिन परंतु किंतु मगर बल्कि क्योंकि इसलिए ताकि फिर बाद पहले साथ बिना लिए द्वारा अनुसार प्रति ओर तरफ पास दूर ऊपर नीचे अंदर बाहर आगे पीछे बीच सामने दौरान संबंध संबंधी बारे वाला वाली वाले " +
    "सब सभी सारे सारी पूरा पूरी पूरे हर प्रत्येक अन्य दूसरा दूसरी दूसरे पहला पहली अगला अगली अगले पिछला पिछले पिछली बहुत अधिक कम ज्यादा थोड़ा थोड़ी केवल सिर्फ लगभग कृपया धन्यवाद नमस्ते नमस्कार प्रणाम " +
    // verbs
    "कर करें करे करो करना करने करता करती करते किया किए की कीजिए करके करूं करूंगा करूंगी करेंगे करेगा दिया दी दिए दे दें देना देने देता देती दीजिए लिया लिए ली ले लें लेना लेने लीजिए आया आई आए आना आने आता आती आते जा जाना जाने जाएं जाए जाएगा जाएगी " +
    "सकता सकती सकते सके चाहिए चाहता चाहती चाहते चाहूंगा चाहूंगी रहना रहने रहता रहती रहते मिला मिली मिले मिलना मिलने भेजा भेजी भेजे भेज भेजें भेजना भेजने भेजो बताएं बताया बताना बता बताओ बोला बोली कहा कहना कहते पूछा पूछना देखा देखें देखना देख " +
    "लिखा लिखी लिखें लिखना लिख पढ़ा पढ़ना सुना समझा मांगा मांगी चला चली चले चलना लगा लगी लगे लगता रखा रखें रखना बना बनी बने बनाया बनाना बनाएं खोला खोलना बंद चालू शुरू खत्म पूर्ण प्राप्त जमा निकाला निकासी खरीदा बेचा दिखाएं सुनिश्चित " +
    "बैठक मुलाकात काम कार्य कार्यरत नौकरी बात बातें मदद सहायता जरूरत आवश्यकता आवश्यक जरूरी जल्द जल्दी तुरंत शीघ्र आज कल परसों अभी सुबह शाम रात दोपहर दिन सप्ताह हफ्ते हफ्ता महीने महीना माह साल वर्ष घंटे मिनट समय बजे " +
    "जनवरी फरवरी मार्च अप्रैल मई जून जुलाई अगस्त सितंबर सितम्बर अक्टूबर अक्तूबर नवंबर नवम्बर दिसंबर दिसम्बर सोमवार मंगलवार बुधवार गुरुवार शुक्रवार शनिवार रविवार " +
    "एक दो तीन चार पांच छह सात आठ नौ दस बीस पच्चीस तीस चालीस पचास सौ हजार लाख करोड़ प्रथम द्वितीय तृतीय आधा नया नई नए पुराना पुरानी पुराने अच्छा अच्छी अच्छे बड़ा बड़ी बड़े छोटा छोटी छोटे सही गलत ठीक खराब " +
    "बदलने मिलते मिलती मिलता दर्ज रिकॉर्ड सूचित जन स्वास्थ्य राष्ट्रीय अंतरराष्ट्रीय सामाजिक आर्थिक राजनीतिक प्राकृतिक वैज्ञानिक विभिन्न मुख्य प्रमुख महत्वपूर्ण संभव अलग समान एक्स बने बनता बनती बनते माना माने मानते कहलाता कहलाती पाया पाई पाए पाता पाती पाते " +
    "रूप रूपों प्रयोग उपयोग इस्तेमाल आदि अतः किन्तु परन्तु भाग हिस्सा अंश संसार विश्व मनुष्य मानव शरीर जल वायु हवा अग्नि भूमि पृथ्वी सूर्य पेड़ पौधे पौधों पशु पक्षी जंगल नदी नदियों समुद्र पर्वत पहाड़ खेत खेती कृषि फसल फसलों बीज मिट्टी खेल खिलाड़ी खिलाड़ियों " +
    "इतिहास संस्कृति साहित्य कला संगीत नृत्य विज्ञान गणित तकनीक प्रौद्योगिकी निर्माण विकसित स्थापना स्थापित संगठन समूह समिति परिषद सदस्यों संसद चुनाव कानून न्यायालय अदालत पुलिस सेना युद्ध शांति स्वतंत्रता अधिकार उत्तर दक्षिण पूर्व पश्चिम उत्तरी दक्षिणी पूर्वी पश्चिमी " +
    "सफेद काला काली काले लाल नीला पीला हरा रंग आकार गोल लंबा लंबी चौड़ा ऊंचा ऊंची गहरा तेज धीरे आसान कठिन मुश्किल सरल साफ गंदा गर्म ठंडा सूखा गीला ताजा शुद्ध मुफ्त महंगा सस्ता उपलब्ध शामिल आधारित संबंधित प्रभाव प्रभावित परिणामस्वरूप वृद्धि कमी स्तर मान संकेत " +
    // the most frequent of the rest in encyclopedia articles, without those that are also names
    "होने तरह सबसे अर्थ बाहरी कई आधुनिक सन्दर्भ जबकि इसी प्रदान जिससे जिसे जिसमें प्राचीन जिस दृष्टि अनेक भिन्न विशिष्ट कभी स्पष्ट देते समाज निर्धारित माध्यम उत्पादन पड़ता जिसका निश्चित " +
    "बनाने पर्याप्त अध्ययन जिसके प्रक्रिया अर्थात् तत्व काल रखने वर्णन युग मूल होकर इससे व्यापक उच्च तैयार साधन चिकित्सा लेकर अनुभव आमतौर परिभाषा उत्पन्न व्यवस्था अतिरिक्त उत्पत्ति पैदा " +
    "विपरीत पड़ती सीमित विचार ज्ञान बनाए उनमें तौर काफी तुलना तरीके स्वरूप मात्र इनमें वास्तव दिखाई उसी मानसिक अर्थात अक्सर साधारण उससे सिद्धांत पूर्ति अनिवार्य स्थिर सहायक पुस्तक लाभ " +
    "इत्यादि क्षमता प्रायः परिभाषित भूमिका अधिकांश व्यवहार जीवित अंतर इतना सुरक्षा लेते अस्तित्व रखते लेता शारीरिक जिसकी सरकारी मे होनी निर्भर पद्धति जिनके योग्य यही मध्य हालांकि जुड़े " +
    "संभावना समस्याओं उतना व्याख्या सफल बढ़ तेजी अमेरिका आ क्रिया खोज सम्मिलित महत्व पालन सभ्यता छोड़ यद्यपि भेद व्यापार अवधारणा मिलकर अंग नियंत्रण संस्थाओं व्यावसायिक मनोरंजन जिन्हें " +
    "संयुक्त अपेक्षा प्रस्तुत जिनका उचित अत्यधिक मिल बन मस्तिष्क बनाकर चर्चा जिनकी वही वास्तविक कराने जाये हेतु गैर सम्पूर्ण विभाजित प्रसार प्राप्ति प्रतिशत उत्पादक लगाना जिन व्यवस्थित लाने " +
    "समझने खाद्य योगदान सांस्कृतिक हिस्से अवस्था पशुओं पड़ मौलिक धार्मिक अर्थव्यवस्था परंपरा छोड़कर मान्यता भारी कहीं महिलाओं चुका प्रणाली यूरोप बौद्धिक वीं प्रसिद्ध अलावा जिनमें कर्म " +
    "पश्चात् अवश्य अत्यंत जनता उपयुक्त युक्त समस्त पड़े अनुमान सहयोग सफलता विस्तृत जटिल जितनी स्वाभाविक रखकर भाव आम शोध गति शायद सामान्यतः जिसमे व्यक्तित्व पैमाने ऐतिहासिक बाह्य लोकप्रिय " +
    "लगाने हित अंतर्गत सुविधा विधि एकत्रित गुण जितना व्यक्तिगत वस्तुओं वहीं स्रोत बिक्री अनुरूप दिशा दायित्व सम्बन्ध विश्लेषण मशीन दृष्टिकोण व्यक्त तकनीकी पहुँच नामक प्रधान मन स्वस्थ आहार " +
    "पदार्थ सेवन विटामिन सुधार लगातार संरचना देखते बढ़ने दौर घटनाओं परिचय परिस्थिति मौत नींद प्राणी पवित्र प्रतीत भाँति जाकर संपत्ति निहित प्रधानता फलस्वरूप गंभीर शिक्षण मुख्यतः परम्परा " +
    "स्वतंत्र आदिम करनेवाले सम्पत्ति रख दर्जा आवश्यकताओं महाभारत वयस्क संचार ढंग विशेषकर लागू पड़ते नष्ट यूनान शिक्षित सदी बेहतर मुक्त प्रेरित बढ़ती चाहे औषधि उपकरण करनी प्रदर्शन विस्तार " +
    "व्यय खाली समझ खर्च प्राथमिक पृथक बढ़ता सामना रक्षा प्रयोजन रखी खड़े मुद्रा प्रकाशित प्रयुक्त शब्दावली बनाते लिखित शुरुआत चीन पत्रिका एशिया हमेशा इनसे जान पहलुओं जोखिम घटना भले तथ्य मानी " +
    "सम्बन्धित निर्धारण बराबर सीमा सिद्धान्त अभाव विक्रय माँग दबाव औसत देनी मूल्यांकन व्यापारिक निकालने आधारभूत पूर्णतः निवेश बढ़े बढ़ोतरी कल्याण लागत मतलब मौजूद दैनिक स्वीकार नियंत्रित " +
    "जुड़ा वाणिज्यिक उद्भव न्यूनतम प्रभावी अमेरिकी अर्जित रखता संस्थान अन्तर ऑफ जगत विशेषता बताते जर्मनी महसूस पोषक परिवर्तित जर्नल अधिकतर प्रकाशन अनुसंधान हुये ज्ञात परिभाषाओं बिल्कुल बदलते " +
    "संज्ञा महत्त्वपूर्ण जानने लेख सूत्र वर्गीकृत प्रवृत्ति स्वभाव अन्तर्गत आशय महत्त्व " +
  // people, unnamed
    "लोग व्यक्ति आदमी औरत महिला पुरुष स्त्री अन्य लड़का लड़की बच्चा बच्ची बच्चे बच्चों भाई बहन मां माता पिता पापा मम्मी पति पत्नी पुत्र पुत्री बेटा बेटी दादा दादी नाना नानी चाचा चाची मामा मामी मित्र दोस्त पड़ोसी परिवार साहब महोदय महोदया सर मैडम " +
    "श्रीमान श्री श्रीमती सुश्री कुमारी डॉ डॉक्टर प्रोफेसर शिक्षक शिक्षिका अध्यापक अध्यापिका छात्र छात्रा विद्यार्थी किसान व्यापारी वकील इंजीनियर नर्स गृहिणी मजदूर अधिकारी कर्मचारी प्रबंधक निदेशक अध्यक्ष सचिव प्रधानाचार्य लिपिक चालक मालिक स्वामी किरायेदार " +
    "ग्राहक रोगी मरीज आवेदक आवेदिका खाताधारक प्रेषक प्राप्तकर्ता चिकित्सक विक्रेता क्रेता खरीदार अभिभावक संरक्षक नामांकित लाभार्थी गवाह साक्षी यात्री सदस्य धारक भवदीय भवदीया आपका आपकी प्रार्थी प्रार्थिनी विश्वासी विनीत " +
    // forms and papers
    "नाम पूरा उपनाम पता स्थायी वर्तमान निवास निवासी जन्म जन्मतिथि तिथि तारीख दिनांक स्थान आयु उम्र लिंग धर्म जाति वर्ग राष्ट्रीयता भारतीय व्यवसाय पेशा शिक्षा योग्यता वैवाहिक स्थिति विवाहित अविवाहित हस्ताक्षर फोटो चित्र मोहर मुहर " +
    "संख्या नंबर नम्बर क्रमांक क्रम कोड पिन पिनकोड राज्य जिला तहसील गांव शहर नगर देश भारत सरकार विभाग मंत्रालय कार्यालय दफ्तर ऑफिस केंद्र शाखा मोबाइल फोन टेलीफोन दूरभाष ईमेल मेल वेबसाइट संपर्क सम्पर्क " +
    "आवेदन पत्र प्रपत्र फॉर्म प्रमाण प्रमाणपत्र दस्तावेज दस्तावेजों कागज कागजात प्रति प्रतिलिपि सूची सूचना विवरण विषय संदर्भ सेवा सेवाएं निवेदन अनुरोध प्रार्थना शिकायत समस्या समाधान स्वीकृत स्वीकृति अस्वीकृत अनुमति नियम शर्तें शर्त घोषणा घोषित सत्य " +
    "संलग्न संलग्नक उपरोक्त निम्न निम्नलिखित उक्त कुल योग जोड़ विशेष टिप्पणी नोट उद्देश्य कारण प्रकार श्रेणी पंजीकरण पंजीयन पंजीकृत जारी वैध वैधता मान्य समाप्ति अंतिम आरंभ प्रारंभ अवधि आधार पैन पासपोर्ट लाइसेंस ड्राइविंग मतदाता पहचान कार्ड राशन " +
    // money
    "बैंक खाता खाते खातों अकाउंट राशि रकम रुपये रुपए रुपया रुपयों पैसे पैसा भुगतान लेनदेन शेष बकाया ऋण कर्ज लोन ब्याज दर किस्त किस्तें चेक नकद ऑनलाइन यूपीआई आईएफएससी बीमा पॉलिसी प्रीमियम आय आयकर कर जीएसटी वेतन बचत चालू जमा निकासी " +
    "बिल चालान रसीद इनवॉइस विवरणी मूल्य कीमत दाम छूट मात्रा इकाई वस्तु वस्तुएं सामान माल उत्पाद सेवा ऑर्डर आदेश डिलीवरी पार्सल दुकान स्टोर कंपनी कम्पनी फर्म प्राइवेट लिमिटेड ट्रेडर्स उद्योग इंडस्ट्रीज एंटरप्राइजेज " +
    "चावल दाल आटा गेहूं चीनी चाय कॉफी दूध तेल नमक मसाला मसाले सब्जी फल कपड़ा कपड़े साड़ी कुर्ता किताब किताबें कलम कुर्सी मेज घड़ी पंखा टीवी फ्रिज कंप्यूटर लैपटॉप किलो किलोग्राम ग्राम लीटर मीटर पीस दर्जन पैकेट डिब्बा " +
    // health
    "अस्पताल क्लिनिक क्लीनिक दवा दवाई दवाइयां दवाएं गोली गोलियां खुराक जांच रिपोर्ट रक्त खून रक्तचाप शुगर मधुमेह बुखार खांसी सर्दी जुकाम दर्द सिरदर्द पेट सिर छाती कमर आंख आंखें दांत हड्डी दिल हृदय संक्रमण एलर्जी बीमारी रोग इलाज उपचार निदान सलाह परामर्श " +
    "पर्चा पर्ची भर्ती छुट्टी ऑपरेशन सर्जरी टीका वजन लंबाई तापमान सामान्य लक्षण आराम पानी भोजन खाना खाने नाश्ता नाश्ते बार रोज रोजाना नियमित " +
    // home, travel, work, study
    "घर मकान फ्लैट प्लॉट मंजिल कमरा कमरे किराया भवन इमारत अपार्टमेंट सोसाइटी कॉलोनी कालोनी गली मोहल्ला मार्ग रोड सड़क चौक चौराहा बाजार सेक्टर वार्ड ब्लॉक लेन विहार एन्क्लेव नजदीक निकट " +
    "यात्रा ट्रेन रेल बस हवाई जहाज उड़ान टिकट स्टेशन हवाईअड्डा गाड़ी वाहन कार बाइक स्कूटर बिजली गैस पानी इंटरनेट कनेक्शन मीटर स्कूल विद्यालय कॉलेज विश्वविद्यालय कक्षा परीक्षा परिणाम अंक विद्या फीस शुल्क प्रवेश " +
    "परियोजना योजना टीम मीटिंग प्रोजेक्ट मैनेजर बॉस संदेश मैसेज कॉल जवाब उत्तर सवाल प्रश्न जानकारी खबर समाचार शब्द वाक्य अनुवाद सारांश हिंदी हिन्दी अंग्रेजी भाषा मराठी नेपाली संस्कृत उदाहरण तरीका स्वागत बधाई शुभकामनाएं शुभ जन्मदिन शादी विवाह त्योहार दिवाली होली ईद " +
    "प्रिय आदरणीय माननीय सादर आशा उम्मीद विश्वास खुशी दुख चिंता डर प्यार जीवन दुनिया लोगों बातों दिनों सालों वर्षों महीनों मामला मामले क्षेत्र इलाका इलाके जगह रास्ता मौसम बारिश गर्मी सर्दियों ध्यान कोशिश प्रयास निर्णय फैसला परिवर्तन बदलाव बदल बदलना बदलें अपडेट रद्द पुष्टि जांचें"
);

/** Verb forms no name ends in: "आएंगे", "करूंगी", "दीजिए", "बताओ" */
const VERB_FORM = /.(?:एंगे|ेंगे|ूंगा|ूंगी|ऊंगा|ऊंगी|एगा|एगी|ेगा|ेगी|ोगे|ोगी|इए|िए|िये|ाओ|ाइये)$/;

const common = (n: string): boolean => COMMON.has(n) || VERB_FORM.test(n);
/** Plurals and adjectives no name ends in; only for what the model is asked ("ढिल्लों" is a surname) */
const WORD_FORM = /.(?:ों|ियां|ाएं|ीय|ात्मक|ीकरण)$/;
/** A word that names nobody when it stands alone ("देवी" in "देव-देवी") */
export const isHindiCommon = (word: string): boolean => [COMMON, TITLES, WEAK].some((l) => l.has(norm(word))) || VERB_FORM.test(norm(word));

interface Token { raw: string; n: string; start: number; end: number }
export interface HindiHit { match: string; start: number; end: number }

const tokensOf = (text: string): Token[] => [...text.matchAll(WORD)].map((m) => ({ raw: m[0], n: norm(m[0]), start: m.index!, end: m.index! + m[0].length }));
/** Does a stand-in hold a telling Devanagari word of the real value ("शिव विहार" -> "शिव नगर")? */
export function sharesHindiWord(real: string, fake: string): boolean {
  const has = new Set(tokensOf(fake).map((t) => t.n));
  return tokensOf(real).some((t) => t.n.length >= 2 && !COMMON.has(t.n) && has.has(t.n));
}
/** Nothing but a space (or an initial's full stop) between two words: they can be one name */
const beside = (text: string, a: Token, b: Token): boolean => /^[ \t.]{1,3}$/.test(text.slice(a.end, b.start));
const isFirst = (t: Token) => FIRST_NAMES.has(t.n);
const isSurname = (t: Token) => SURNAMES.has(t.n);
const nameWord = (t: Token) => !common(t.n) && !TITLES.has(t.n) && (!WORD_FORM.test(t.n) || isSurname(t));

/** Names of people written in Devanagari */
export function detectHindiNames(text: string): HindiHit[] {
  if (!HINDI.test(text)) return [];
  const toks = tokensOf(text);
  const out: HindiHit[] = [];
  const add = (start: number, end: number) => {
    if (end > start && !out.some((o) => start < o.end && end > o.start)) out.push({ match: text.slice(start, end), start, end });
  };
  /** up to four name words from token i on; a word that is also an everyday one ("कुमार", "सरकार") counts after another */
  const run = (i: number): number => {
    let j = i;
    while (j < toks.length && j - i < 4 && (nameWord(toks[j]) || (j > i && isSurname(toks[j]))) && (j === i || beside(text, toks[j - 1], toks[j]))) j++;
    return j;
  };
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    const rest = text.slice(t.end);
    // a label: "नाम: ...", "पिता का नाम - ...", "रोगी: ...".
    const colon = /^[ \t]*[:：\-–।]+[ \t]*/.exec(rest);
    const thing = t.n === norm("नाम") && i >= 2 && THINGS.has(toks[i - 2].n) && /^(?:का|की|के)$/.test(toks[i - 1].n);
    // without a colon: "मेरा नाम राहुल है", "पिता का नाम रमेश है", not "इसका नाम विमान पड़ा"
    const whose = i > 0 && (WHOSE.has(toks[i - 1].n) || (i > 1 && PERSON_LABELS.has(toks[i - 2].n)));
    const label = !thing && (t.n === norm("नाम") ? colon ?? (whose ? /^[ \t]+/.exec(rest) : null) : PERSON_LABELS.has(t.n) ? colon : null);
    const title = TITLES.has(t.n) ? /^[ \t.]{1,3}/.exec(rest) : null;
    const gap = label ?? title;
    if (gap) {
      const at = t.end + gap[0].length;
      let k = i + 1;
      while (k < toks.length && TITLES.has(toks[k].n) && text.slice(toks[k - 1].end, toks[k].start).trim().length <= 1) k++; // "नाम: श्रीमती ..."
      const begins = k === i + 1 ? toks[k]?.start === at : k < toks.length;
      const j = begins ? run(k) : k;
      if (begins && j > k) {
        add(toks[k].start, toks[j - 1].end);
        i = j - 1;
        continue;
      }
      // the label is Hindi, the name is not ("नाम: Sunita Sharma")
      const latin = label && colon && /^[A-Z][A-Za-z.'’-]+(?:[ \t]+[A-Z][A-Za-z.'’-]*){0,3}/.exec(text.slice(at));
      if (latin) add(at, at + latin[0].length);
    }
  }
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    const next = toks[i + 1];
    const pair = next !== undefined && beside(text, t, next) && isSurname(next);
    if (isFirst(t) && (pair || !WEAK_FIRST.has(t.n))) {
      let j = i + 1;
      while (j < toks.length && j - i < 4 && beside(text, toks[j - 1], toks[j]) && isSurname(toks[j])) j++;
      // a surname the list doesn't know, where the name has none yet ("राहुल बागड़ी")
      if (j === i + 1 && next && beside(text, t, next) && nameWord(next) && !isFirst(next)) j++;
      add(t.start, toks[j - 1].end);
      i = j - 1;
    } else if (!isFirst(t) && !isSurname(t) && nameWord(t) && pair && !WORD_SURNAMES.has(next.n)) {
      // a first name the list doesn't know, in front of a surname
      const j = run(i + 1 < toks.length && isSurname(toks[i + 1]) ? i : i + 1);
      add(t.start, toks[Math.max(j, i + 2) - 1].end);
      i = Math.max(j, i + 2) - 1;
    } else if (isSurname(t) && (!WEAK.has(t.n) || pair)) {
      add(t.start, pair ? next.end : t.end);
      if (pair) i++;
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

const STREET_WORDS = "नगर|मार्ग|रोड|सड़क|कॉलोनी|कालोनी|गली|मोहल्ला|विहार|पुरम|पुरी|गंज|चौक|बाजार|बाज़ार|अपार्टमेंट|अपार्टमेंट्स|सोसाइटी|भवन|सदन|निवास|एन्क्लेव|लेन|सेक्टर|ब्लॉक|पेठ|वाडी|टोला|पाड़ा|बाग|कुंज|पार्क|एक्सटेंशन|लाइन्स|लाइंस";
const W = `[${LETTER}]+`;
/** "42 गांधी नगर, जयपुर, राजस्थान 302015", "मकान नं. 7/B, शिव कॉलोनी".
 *  Gaps are at most 8 spaces: without a limit, a long run of them takes quadratic time */
const HOUSE = new RegExp(
  `(?<![${LETTER}\\p{N}/-])((?:(?:मकान|फ्लैट|प्लॉट|हाउस|भूखंड)[ \\t]{0,8}(?:नंबर|नं\\.?|संख्या|सं\\.?)?[ \\t]{0,8}[:\\-]?[ \\t]{0,8})?` +
    `[\\d०-९]{1,5}(?:[/-][\\dA-Za-z०-९]{1,4})?[ \\t]?[A-Z]?,?[ \\t]{1,8}(?<between>(?:${W}[ \\t]{1,8}){0,3}?)(?:${STREET_WORDS})(?![${LETTER}])` +
    `(?:,?[ \\t]{0,8}(?:सेक्टर|ब्लॉक|वार्ड)?[ \\t-]{0,8}[\\d०-९]{1,3}(?![\\d०-९]))?)(?<tail>(?:,[ \\t]{0,8}${W}(?:[ \\t]{1,8}${W}){0,2}){0,4}(?:[ \\t,–-]{0,8}[\\d०-९]{3}[ ]?[\\d०-९]{3}(?![\\d०-९]))?)`,
  "gu"
);
/** what "पता:" is followed by, to the end of the line or sentence */
const ADDRESS_LABEL = new RegExp(`(?<![${LETTER}])(?:पता|पते)[ \\t]*[:：\\-–]+[ \\t]*([^\\n।]{4,160})`, "gu");
/** the next field on the same line ends it ("पता: 4 शिव कॉलोनी, इंदौर मोबाइल: 98...") */
const NEXT_FIELD = new RegExp(`[ \\t,;|]+(?:${W}[ \\t]+){0,2}(?:${W}|[A-Za-z]+)[ \\t]*[:：]`, "u");

/** Postal addresses written in Devanagari */
export function detectHindiAddresses(text: string): HindiHit[] {
  if (!HINDI.test(text)) return [];
  const out: HindiHit[] = [];
  const add = (start: number, value: string) => {
    // a loop, not /[...]+$/: that one gets slow on a long run of spaces
    let length = value.length;
    while (length > 0 && /[\s,;|.-]/.test(value[length - 1])) length--;
    const match = value.slice(0, length);
    const end = start + length;
    if (match.length > 3 && !out.some((o) => start < o.end && end > o.start)) out.push({ match, start, end });
  };
  for (const m of text.matchAll(ADDRESS_LABEL)) {
    const next = NEXT_FIELD.exec(m[1]);
    // an address in Latin letters after a Hindi label is one too, unless it is a link or an email address
    const value = next ? m[1].slice(0, next.index) : m[1];
    if (!/@|https?:|www\./.test(value)) add(m.index! + m[0].length - m[1].length, value);
  }
  for (const m of text.matchAll(HOUSE)) {
    // "2 किलो चावल बाजार से": everyday words between the number and the street word
    const { between, tail } = m.groups!;
    if (tokensOf(between).some((t) => COMMON.has(t.n) && !/^(?:नगर|मार्ग)$/.test(t.n))) continue;
    if (!between.trim() && !/मकान|फ्लैट|प्लॉट|हाउस|,/.test(m[0])) continue; // "10 सेक्टर", "3 गली"
    // the words after the street can run on into the sentence: up to the first everyday word
    const sentence = tokensOf(tail).find((t) => COMMON.has(t.n));
    add(m.index!, m[1] + (sentence ? tail.slice(0, sentence.start) : tail));
  }
  return out.sort((a, b) => a.start - b.start);
}

/** Runs of words that no rule knows and that aren't everyday ones, for the local model to judge */
export function hindiCandidates(text: string): string[] {
  if (!HINDI.test(text)) return [];
  const known = [...detectHindiNames(text), ...detectHindiAddresses(text)];
  const out: string[] = [];
  let run: Token[] = [];
  const close = () => {
    const last = run[run.length - 1];
    // a word with a colon after it is a field's label
    if (last && !/^[ \t]*[:：]/.test(text.slice(last.end)) && last.end - run[0].start >= 3) out.push(text.slice(run[0].start, last.end));
    run = [];
  };
  for (const t of tokensOf(text)) {
    const skip = common(t.n) || WORD_FORM.test(t.n) || TITLES.has(t.n) || known.some((k) => t.start < k.end && t.end > k.start);
    if (run.length && (skip || run.length === 4 || !beside(text, run[run.length - 1], t))) close();
    if (!skip) run.push(t);
  }
  close();
  return [...new Set(out)];
}

// Stand-ins for values written in Devanagari: an AI answering in Hindi would write a Latin one its own
// way, and it could not be found in the reply
const FAKE_FIRST =
  "आरव अद्विका ईशान काव्या विहान अनिका रेयांश मायरा कबीर तारा आरुष कियारा देवांश नव्या युवान सान्वी अथर्व इशिता रुद्र अवनि आरोही पार्थ जिया नमन वेदिका समर आद्या लक्ष्य परी ध्रुव मिताली तन्मय ओजस्वी केशव चारु दक्ष भूमिका मयंक हिमानी यश".split(" ");
const FAKE_LAST =
  "मेहरा कालरा बजाज सूरी वाधवा चड्ढा भसीन सेखरी नारंग बागची लाहिड़ी करमाकर हलदर गाडगिल पेंडसे रानाडे बापट गोडबोले केलकर मराठे काटजू कौल हक्सर टंडन मेहरोत्रा सरीन विज दुग्गल ओबेरॉय साहनी वोहरा नंदा कक्कड़ अधिकारी बरुआ सैकिया हजारिका कोठारी लोढ़ा सुराणा".split(" ");
const FAKE_STREETS = ["नेहरू मार्ग", "अशोक विहार", "शांति नगर", "लक्ष्मी नगर", "सरदार पटेल मार्ग", "तिलक रोड", "आदर्श कॉलोनी", "कमला नगर", "सुभाष मार्ग", "राजेंद्र नगर", "विकास पुरी", "स्टेशन रोड", "महावीर कॉलोनी", "गणेश चौक", "इंदिरा नगर", "मॉडल टाउन"];
const FAKE_CITIES = ["इंदौर", "भोपाल", "पटना", "लखनऊ", "जयपुर", "नागपुर", "कानपुर", "रायपुर", "रांची", "देहरादून", "उदयपुर", "जबलपुर"];
const FAKE_COMPANIES = ["सूर्योदय ट्रेडर्स", "नवरंग इंडस्ट्रीज", "हिमालय सप्लाई", "गंगोत्री एंटरप्राइजेज", "उज्ज्वल सर्विसेज", "संगम लॉजिस्टिक्स", "तरंग सॉल्यूशंस", "अरुणोदय ट्रेडिंग", "मंगलम स्टोर्स", "प्रगति केमिकल्स", "सागर टेक्सटाइल्स", "शिखर मोटर्स"];

/** A Devanagari stand-in for a Devanagari value; null for the kinds that have none. pick(n, at) is the caller's seeded number under n */
export function hindiFake(concept: string, real: string, pick: (n: number, at: number) => number, attempt: number): string | null {
  if (!isHindi(real)) return null;
  const of = (list: string[], at: number) => list[(pick(list.length, at) + attempt) % list.length];
  switch (concept) {
    case "PersonName":
      return attempt < 5 ? `${of(FAKE_FIRST, 0)} ${of(FAKE_LAST, 4)}` : `${of(FAKE_FIRST, 0)} ${of(FAKE_FIRST, 8)} ${of(FAKE_LAST, 4)}`;
    case "StreetAddress":
      // a town or a district alone, which a model calls an address
      if (!/\d/.test(real) && tokensOf(real).length < 3 && attempt < 6) return of(FAKE_CITIES, 10);
      return `${pick(899, 2) + 10} ${of(FAKE_STREETS, 6)}, ${of(FAKE_CITIES, 10)}`;
    case "City":
      return of(FAKE_CITIES, 0);
    case "CompanyName":
    case "SupplierName":
      return attempt < 5 ? of(FAKE_COMPANIES, 0) : `${of(FAKE_FIRST, 0)} ${of(FAKE_COMPANIES, 4)}`;
    default:
      return null;
  }
}

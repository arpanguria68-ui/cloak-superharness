// SPDX-License-Identifier: AGPL-3.0-only
import fs from "node:fs";

/**
 * Fake-value pools by locale. Fakes are always picked deterministically from these pools (seeded by
 * the vault salt and the real value), so the same person keeps the same fake. The pools only widen
 * the range of fakes; nothing here ever sees a real value.
 *
 *   SWAPARANG_FAKE_LOCALES=in,us,gb,de   which built-in locales to draw from (default "in"; "global" = all)
 *   SWAPARANG_FAKE_POOLS=pools.json      extra pools, e.g. made by scripts/expand-fake-pools.ts with a local model
 */

export interface FakePools {
  first: string[];
  last: string[];
  streets: string[];
  companies: string[];
  cities: string[];
}

export const BUILTIN_POOLS: Record<string, Partial<FakePools>> = {
  us: {
    first: ["James", "Olivia", "Ethan", "Ava", "Mason", "Harper", "Logan", "Ella", "Lucas", "Grace", "Caleb", "Nora", "Wyatt", "Hazel", "Owen", "Violet", "Carter", "Aubrey", "Hunter", "Stella", "Landon", "Paisley", "Easton", "Skylar"],
    last: ["Whitfield", "Calloway", "Brennan", "Hollis", "Prescott", "Langley", "Merritt", "Abernathy", "Holloway", "Sutherland", "Kingsley", "Marlowe", "Thornton", "Ashby", "Caldwell", "Pendleton", "Radcliffe", "Winslow"],
    streets: ["Maple Avenue", "Oak Ridge Drive", "Cedar Lane", "Willow Court", "Sycamore Street", "Lakeview Terrace", "Hillcrest Road", "Juniper Way"],
    cities: ["Springfield", "Riverton", "Fairview", "Lakewood", "Georgetown", "Franklin", "Clinton", "Madison"]
  },
  gb: {
    first: ["Oliver", "Amelia", "Harry", "Isla", "George", "Poppy", "Alfie", "Freya", "Archie", "Evie", "Theo", "Imogen", "Rory", "Matilda", "Hugo", "Florence"],
    last: ["Ashworth", "Pemberton", "Fairbairn", "Hartley", "Whitmore", "Blakemore", "Carrington", "Duckworth", "Kettering", "Lockwood", "Rowntree", "Sedgwick"],
    streets: ["Kingsway", "Station Road", "Mill Lane", "Church Close", "Victoria Crescent", "Abbey Gardens"],
    cities: ["Ashford", "Kingsbridge", "Marlow", "Thornbury", "Wetherby", "Holmfirth"]
  },
  de: {
    first: ["Lukas", "Mia", "Felix", "Hanna", "Jonas", "Lea", "Maximilian", "Emilia", "Leon", "Clara", "Paul", "Ida", "Moritz", "Greta"],
    last: ["Brandt", "Vogler", "Hartmann", "Lindqvist", "Seidel", "Krämer", "Böhm", "Winkler", "Haas", "Lorenz", "Pfeiffer", "Ostermann"],
    streets: ["Lindenstraße", "Gartenweg", "Am Mühlbach", "Rosenallee", "Schulstraße", "Bergstraße"],
    cities: ["Neustadt", "Waldheim", "Bergen", "Lindau", "Rosenthal", "Altdorf"]
  },
  fr: {
    first: ["Louis", "Chloé", "Gabriel", "Inès", "Arthur", "Léa", "Jules", "Manon", "Hugo", "Camille", "Raphaël", "Zoé"],
    last: ["Delacroix", "Marchand", "Fontaine", "Lefèvre", "Rousseau", "Girard", "Moreau", "Chevalier", "Lambert", "Faure"],
    streets: ["Rue des Lilas", "Avenue des Tilleuls", "Chemin du Moulin", "Place de la Fontaine", "Rue Victor Hugo"],
    cities: ["Villeneuve", "Montval", "Saint-Aubin", "Beaulieu", "Fontenay"]
  },
  es: {
    first: ["Mateo", "Lucía", "Hugo", "Martina", "Pablo", "Sofía", "Álvaro", "Valeria", "Diego", "Carmen", "Javier", "Elena"],
    last: ["Navarro", "Iglesias", "Castillo", "Ortega", "Delgado", "Vidal", "Romero", "Herrera", "Medina", "Serrano"],
    streets: ["Calle Mayor", "Avenida del Sol", "Calle de los Olivos", "Paseo del Prado Nuevo", "Calle Real"],
    cities: ["Villanueva", "San Martín", "Valdemoro", "Torrealta", "Puerto Claro"]
  },
  it: {
    first: ["Leonardo", "Giulia", "Francesco", "Aurora", "Alessandro", "Ginevra", "Lorenzo", "Beatrice", "Matteo", "Chiara"],
    last: ["Esposito", "Bianchi", "Ferraro", "Galli", "Conti", "Marino", "Greco", "Bruno", "Rinaldi", "Caruso"],
    streets: ["Via dei Mille", "Viale delle Rose", "Via Garibaldi Nuova", "Piazza del Pozzo", "Via del Mulino"],
    cities: ["Montefiore", "Castelnuovo", "Borgo Verde", "Villafranca", "Roccabella"]
  },
  nl: {
    first: ["Daan", "Sanne", "Bram", "Fleur", "Thijs", "Lotte", "Joris", "Noor", "Sem", "Femke"],
    last: ["de Vries", "van Dijk", "Bakker", "Visser", "Smit", "Meijer", "de Boer", "Mulder", "Bos", "Vos"],
    streets: ["Kerkstraat", "Dorpsweg", "Molenlaan", "Lindenhof", "Wilgenlaan"],
    cities: ["Zuidveen", "Oosterwijk", "Westerdam", "Noordhout", "Heidebeek"]
  },
  br: {
    first: ["Miguel", "Helena", "Arthur", "Alice", "Heitor", "Laura", "Davi", "Manuela", "Bernardo", "Valentina"],
    last: ["Albuquerque", "Siqueira", "Cavalcanti", "Bittencourt", "Moraes", "Teixeira", "Barros", "Campos", "Pires", "Nogueira"],
    streets: ["Rua das Palmeiras", "Avenida Atlântica Nova", "Rua do Comércio", "Travessa das Flores"],
    cities: ["Vila Nova", "Santa Clara", "Campo Belo", "Bela Vista"]
  },
  mx: {
    first: ["Santiago", "Ximena", "Emiliano", "Regina", "Leonardo", "Renata", "Sebastián", "Camila", "Iker", "Fernanda"],
    last: ["Villarreal", "Garza", "Treviño", "Salinas", "Zamora", "Cárdenas", "Montoya", "Ibarra", "Valdez", "Arellano"],
    streets: ["Calle Hidalgo Norte", "Avenida Reforma Sur", "Calle de la Paz", "Privada Jacarandas"],
    cities: ["San Lorenzo", "Villa Hermosa Nueva", "Santa Rosa", "El Mirador"]
  },
  jp: {
    first: ["Haruto", "Yui", "Sota", "Hina", "Riku", "Mei", "Yuto", "Sakura", "Kaito", "Aoi"],
    last: ["Takahashi", "Fujimoto", "Kobayashi", "Matsuda", "Nakamura", "Ishikawa", "Hayashi", "Morita", "Okada", "Shimizu"],
    streets: ["Sakura-dori", "Midori-cho 2-chome", "Kawabata-dori", "Hikari-machi"],
    cities: ["Minamino", "Higashiyama", "Kitahara", "Nishikawa"]
  },
  cn: {
    first: ["Wei", "Fang", "Jie", "Min", "Hao", "Lan", "Yu", "Xin", "Lei", "Ying"],
    last: ["Zhang", "Wang", "Liu", "Chen", "Zhao", "Huang", "Zhou", "Wu", "Sun", "Ma"],
    streets: ["Heping Road", "Jianshe Avenue", "Renmin Street", "Xinhua Lane"],
    cities: ["Qingshan", "Baihe", "Donghai", "Xiangyang"]
  },
  kr: {
    first: ["Minjun", "Seoyeon", "Jiho", "Jiwoo", "Doyun", "Haeun", "Eunwoo", "Sua", "Siwoo", "Yerin"],
    last: ["Kim", "Lee", "Park", "Choi", "Jung", "Kang", "Cho", "Yoon", "Jang", "Lim"],
    streets: ["Hanbit-ro", "Saebyeok-gil", "Gangbyeon-daero", "Haneul-ro"],
    cities: ["Namsan", "Seongdong", "Haeun", "Byeolmaru"]
  },
  ar: {
    first: ["Omar", "Layla", "Yusuf", "Mariam", "Khalid", "Noor", "Hamza", "Salma", "Faisal", "Huda"],
    last: ["Al-Mansouri", "Haddad", "Al-Farsi", "Nasser", "Khoury", "Al-Hashimi", "Saleh", "Rahman", "Aziz", "Qasim"],
    streets: ["Al Wasl Road", "Palm Street", "Al Noor Avenue", "Jasmine Lane"],
    cities: ["Al Rawda", "Madinat Zayed Nova", "Al Safa", "Al Nahda"]
  },
  za: {
    first: ["Thabo", "Naledi", "Sipho", "Lerato", "Kagiso", "Zanele", "Bongani", "Ayanda", "Lwazi", "Palesa"],
    last: ["Mokoena", "Dlamini", "Nkosi", "Van der Merwe", "Botha", "Khumalo", "Mahlangu", "Naidoo", "Pillay", "Molefe"],
    streets: ["Protea Street", "Jacaranda Avenue", "Baobab Road", "Fynbos Lane"],
    cities: ["Riverlea", "Mooiplaas", "Kloofzicht", "Sunvalley"]
  },
  au: {
    first: ["Jack", "Charlotte", "Noah", "Matilda", "Cooper", "Ruby", "Lachlan", "Sienna", "Harrison", "Mia"],
    last: ["Fairweather", "McAllister", "Kensington", "Goldsworthy", "Harcourt", "Lindsay", "Truscott", "Wakefield"],
    streets: ["Wattle Street", "Banksia Drive", "Eucalypt Avenue", "Kookaburra Close"],
    cities: ["Bayview", "Hillston", "Coral Bay", "Redgum Flat"]
  }
};

const SAFE_ITEM = /^[\p{L}][\p{L}\p{M}' .-]{1,40}$/u;

export function cleanPool(xs: unknown): string[] {
  if (!Array.isArray(xs)) return [];
  const out = new Set<string>();
  for (const x of xs) if (typeof x === "string" && SAFE_ITEM.test(x.trim())) out.add(x.trim());
  return [...out];
}

/** Merge the configured built-in locales and the optional pool file onto the base (Indian) pools */
export function resolvePools(base: FakePools, env: NodeJS.ProcessEnv = process.env): FakePools {
  const raw = (env.SWAPARANG_FAKE_LOCALES ?? "in").toLowerCase().split(/[,\s]+/).filter(Boolean);
  const locales = raw.includes("global") ? ["in", ...Object.keys(BUILTIN_POOLS)] : raw;
  const out: FakePools = { first: [], last: [], streets: [], companies: [...base.companies], cities: [] };
  const add = (p: Partial<FakePools>) => {
    for (const k of ["first", "last", "streets", "companies", "cities"] as const) {
      for (const v of cleanPool(p[k])) if (!out[k].includes(v)) out[k].push(v);
    }
  };
  if (locales.includes("in") || locales.length === 0) add({ first: base.first, last: base.last, streets: base.streets, cities: base.cities });
  for (const l of locales) if (BUILTIN_POOLS[l]) add(BUILTIN_POOLS[l]);
  const file = env.SWAPARANG_FAKE_POOLS;
  if (file) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, Partial<FakePools>>;
      for (const [locale, pool] of Object.entries(parsed)) if (locales.includes(locale) || raw.includes("global") || !BUILTIN_POOLS[locale]) add(pool);
    } catch (err) {
      console.error(`[swaparang] Ignoring fake pool file ${file}: ${(err as Error).message}`);
    }
  }
  // never leave a pool empty (an unknown locale falls back to the base pools)
  if (out.first.length === 0 || out.last.length === 0) add({ first: base.first, last: base.last });
  if (out.streets.length === 0) add({ streets: base.streets });
  return out;
}

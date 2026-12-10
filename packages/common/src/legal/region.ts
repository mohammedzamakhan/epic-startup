import { type LegalRegion } from './types.ts'

const EU_COUNTRIES = new Set([
	'AT',
	'BE',
	'BG',
	'HR',
	'CY',
	'CZ',
	'DK',
	'EE',
	'FI',
	'FR',
	'DE',
	'GR',
	'HU',
	'IE',
	'IT',
	'LV',
	'LT',
	'LU',
	'MT',
	'NL',
	'PL',
	'PT',
	'RO',
	'SK',
	'SI',
	'ES',
	'SE',
	'IS',
	'LI',
	'NO',
	'CH',
])

/** The privacy regime an ISO 3166 country code falls under, or null. */
export function regionOfCountry(
	country: string | null | undefined,
): LegalRegion | null {
	const code = country?.trim().toUpperCase()
	if (!code) return null
	if (code === 'SA') return 'ksa'
	if (code === 'GB' || code === 'UK') return 'uk'
	if (code === 'US') return 'us'
	if (EU_COUNTRIES.has(code)) return 'eu'
	return 'other'
}

/** A guess from the site's main language when no country is known. */
function regionOfLocale(locale: string | null | undefined): LegalRegion | null {
	switch (locale) {
		case 'ar':
			return 'ksa'
		case 'de':
		case 'fr':
		case 'es':
			return 'eu'
		case 'zh':
			return 'other'
		default:
			return null
	}
}

const UK_NAMES = [
	'united kingdom',
	'uk',
	'gb',
	'great britain',
	'britain',
	'england',
	'scotland',
	'wales',
	'northern ireland',
]
const US_NAMES = ['united states', 'united states of america', 'usa', 'us']
const EU_NAMES = [
	'france',
	'germany',
	'deutschland',
	'spain',
	'españa',
	'italy',
	'italia',
	'netherlands',
	'nederland',
	'holland',
	'belgium',
	'belgique',
	'belgië',
	'austria',
	'österreich',
	'ireland',
	'éire',
	'portugal',
	'sweden',
	'sverige',
	'denmark',
	'danmark',
	'finland',
	'suomi',
	'poland',
	'polska',
	'greece',
	'czech republic',
	'czechia',
	'hungary',
	'romania',
	'bulgaria',
	'croatia',
	'hrvatska',
	'slovakia',
	'slovenia',
	'estonia',
	'latvia',
	'lithuania',
	'luxembourg',
	'malta',
	'cyprus',
	'iceland',
	'liechtenstein',
	'norway',
	'norge',
	'switzerland',
	'schweiz',
	'suisse',
	'svizzera',
	'cesko',
	'magyarorszag',
	'romania',
	'luxemburg',
	'letzebuerg',
	'slovensko',
	'slovenija',
	'eesti',
	'latvija',
	'lietuva',
	'ελλαδα',
	'κυπρος',
	'българия',
	'european union',
	'eu',
]

const KSA_NAMES = [
	'saudi arabia',
	'kingdom of saudi arabia',
	'ksa',
	'السعودية',
	'المملكة العربية السعودية',
]

/** Lower case, accents removed: "Česko" and "cesko" are the same name. */
function fold(text: string): string {
	return text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
}

const COUNTRY_NAMES = new Map<string, LegalRegion>([
	...UK_NAMES.map((name) => [fold(name), 'uk'] as const),
	...US_NAMES.map((name) => [fold(name), 'us'] as const),
	...EU_NAMES.map((name) => [fold(name), 'eu'] as const),
	...KSA_NAMES.map((name) => [fold(name), 'ksa'] as const),
])

/**
 * Royal Mail postcodes, e.g. SW1A 1AA, M1 1AE, BT1 5GS (Northern Ireland), and
 * the special GIR 0AA.
 */
const UK_POSTCODE = /(?:\b[a-z]{1,2}\d[a-z\d]?\s*\d[a-z]{2}|\bgir\s*0aa)$/u
/**
 * A US state and ZIP at the end, e.g. "Greece, NY 14612". Some codes are common
 * words (IN, OR, ME, ID, HI, OK, LA), which is fine because a 5-digit ZIP must
 * follow.
 */
const US_STATE_ZIP = new RegExp(
	`\\b(${[
		'al',
		'ak',
		'az',
		'ar',
		'ca',
		'co',
		'ct',
		'de',
		'dc',
		'fl',
		'ga',
		'hi',
		'id',
		'il',
		'in',
		'ia',
		'ks',
		'ky',
		'la',
		'me',
		'md',
		'ma',
		'mi',
		'mn',
		'ms',
		'mo',
		'mt',
		'ne',
		'nv',
		'nh',
		'nj',
		'nm',
		'ny',
		'nc',
		'nd',
		'oh',
		'ok',
		'or',
		'pa',
		'ri',
		'sc',
		'sd',
		'tn',
		'tx',
		'ut',
		'vt',
		'va',
		'wa',
		'wv',
		'wi',
		'wy',
	].join('|')})\\s+\\d{5}(?:-\\d{4})?$`,
	'u',
)

/** A country's ISO code in front of its postcode, e.g. "DE 10119", "ES-28001". */
const ISO_POSTCODE = /^([a-z]{2})[-\s]\d{4,5}$/u

/**
 * A US state and ZIP at the end. DE is Delaware and Germany's ISO code, but
 * Delaware's ZIPs all start 197-199, so "DE 10119" is a German postcode.
 */
function isUsStateZip(part: string): boolean {
	const match = US_STATE_ZIP.exec(part)
	if (!match) return false
	const zip = /\d{5}/u.exec(part)?.[0] ?? ''
	return match[1] !== 'de' || /^19[789]/u.test(zip)
}
/** A letter prefix and digits only, e.g. "d-10119" or "l-1009". */
const POSTAL_FRAGMENT = /^[a-z]{1,2}-?\s?\d{3,}$/u
/** Words that make a trailing country name part of a place name. */
const PLACE_NAME_PREFIXES = new Set([
	'new',
	'little',
	'north',
	'south',
	'east',
	'west',
	'upper',
	'lower',
	'old',
	'mount',
])

/**
 * Whether a part holds a postcode in any national format: four or more digits
 * in all ("75007", "114 32", "00-001", "D02 X285"), or a UK postcode ("SW1A
 * 2AA"). A street number alone ("12") is not one.
 */
function holdsPostcode(part: string): boolean {
	return (
		(part.match(/\d/gu) ?? []).length >= 4 ||
		/\b[a-z]{1,2}\d[a-z\d]?\s*\d[a-z]{2}\b/u.test(part)
	)
}

/**
 * The region of a part that names a country: the whole part ("Germany",
 * "The Netherlands", "10115 Germany"), or, only when the part holds a postcode
 * (four or more digits, or a UK postcode), the part ending in one ("75007 Paris
 * France"). Without a postcode a trailing country word is as likely to be a
 * place name ("Orange Greece", "Fort Ireland", "Little Italy"), so only the
 * exact name counts. Even with one, a place-name word just before it ("New
 * England") rules it out.
 */
function regionOfCountryPart(part: string): LegalRegion | null {
	// Tokens with digits (postcodes) and dots ("U.S.A.") are not the name.
	const raw = part
		.split(/\s+/u)
		.filter((token) => !/\d/u.test(token))
		.map((token) => token.replace(/\./gu, ''))
		.filter(Boolean)
	// "The Netherlands", "The United Kingdom".
	const words = raw[0] === 'the' ? raw.slice(1) : raw
	const whole = COUNTRY_NAMES.get(words.join(' '))
	if (whole) return whole
	if (!holdsPostcode(part)) return null
	// Longest country name first, up to four words ("united states of america").
	for (let size = Math.min(4, words.length - 1); size >= 1; size--) {
		const region = COUNTRY_NAMES.get(words.slice(-size).join(' '))
		if (!region) continue
		const prefix = words.at(-size - 1)
		if (prefix && PLACE_NAME_PREFIXES.has(prefix)) return null
		return region
	}
	return null
}

/**
 * A guess from a free-text address, strongest signal first:
 *
 * 1. The last line or comma-separated part that has letters (a bare postcode
 *    part is skipped) decides it when it ends in a US state and ZIP or a UK
 *    postcode, or when it is a country name on its own. Reading only that part
 *    keeps "New South Wales", "New England", "Little Italy" and "Greece, NY
 *    14612" from counting as a country.
 * 2. Only then a Saudi city or country word anywhere (a weak signal, so
 *    "Riyadh Street, Manchester M1 1AE" stays UK).
 *
 * Switzerland, Norway, Iceland and Liechtenstein count as `eu` here, as in
 * `regionOfCountry`: their privacy rules follow the GDPR closely enough that
 * the stricter consent default is the safe one.
 */
function regionOfAddress(
	address: string | null | undefined,
): LegalRegion | null {
	const text = fold(address ?? '').trim()
	if (!text) return null
	const parts = text
		.split(/[\n,;]+/u)
		.map((part) => part.replace(/[\s.]+$/u, '').trim())
		.filter((part) => /\p{L}/u.test(part))
	const last = parts.at(-1)
	const before = parts.at(-2)
	if (last) {
		if (isUsStateZip(last)) return 'us'
		// An ISO code and postcode: "Berlin, DE 10119", "Madrid, ES-28001".
		const prefixed = ISO_POSTCODE.exec(last)
		if (prefixed) {
			const region = regionOfCountry(prefixed[1])
			if (region && region !== 'other' && region !== 'us') return region
		}
		if (UK_POSTCODE.test(last)) return 'uk'
		const byName = regionOfCountryPart(last)
		if (byName) return byName
		// A last part that is only a postal fragment ("D-10119") leaves the
		// country in the part before it.
		if (before && POSTAL_FRAGMENT.test(last)) {
			const named = regionOfCountryPart(before)
			if (named) return named
		}
	}
	if (/\b(saudi|riyadh|jeddah|ksa)\b/u.test(text)) return 'ksa'
	if (/السعودية|الرياض|جدة/u.test(text)) return 'ksa'
	return null
}

/**
 * Which privacy rules a site is under: the country the operator gave, else
 * where its customer data lives (KSA), else the site's language, else US.
 */
export function legalRegionFor(input: {
	country?: string | null
	dataRegion?: string | null
	defaultLocale?: string | null
	address?: string | null
}): LegalRegion {
	const byCountry = regionOfCountry(input.country)
	if (byCountry) return byCountry
	if (input.dataRegion === 'ksa') return 'ksa'
	const byAddress = regionOfAddress(input.address)
	if (byAddress) return byAddress
	return regionOfLocale(input.defaultLocale) ?? 'us'
}

export type ConsentMode = 'required' | 'notice' | 'off'

/**
 * The banner mode a site starts with: Required for the EU, UK and KSA (and
 * anywhere we cannot tell it is a US-style regime), Notice only for the US.
 */
export function defaultConsentMode(region: LegalRegion): ConsentMode {
	return region === 'us' ? 'notice' : 'required'
}

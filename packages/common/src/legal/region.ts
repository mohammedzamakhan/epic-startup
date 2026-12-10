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
	'european union',
	'eu',
]

const COUNTRY_NAMES = new Map<string, LegalRegion>([
	...UK_NAMES.map((name) => [name, 'uk'] as const),
	...US_NAMES.map((name) => [name, 'us'] as const),
	...EU_NAMES.map((name) => [name, 'eu'] as const),
])

/** Royal Mail postcodes, e.g. SW1A 1AA, M1 1AE, BT1 5GS (Northern Ireland). */
const UK_POSTCODE = /\b[a-z]{1,2}\d[a-z\d]?\s*\d[a-z]{2}$/u
/** A US state and ZIP at the end, e.g. "Greece, NY 14612". */
const US_STATE_ZIP = new RegExp(
	`\\b(?:${[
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

/**
 * A guess from a free-text address. Country names are only read from the last
 * line or comma-separated part (where a postal address puts the country), and
 * only when it is the whole part, so "New South Wales", "New England", "Little
 * Italy" and "Greece, NY 14612" do not count. A UK postcode or a US state and
 * ZIP at the end also decide it.
 */
function regionOfAddress(
	address: string | null | undefined,
): LegalRegion | null {
	const text = (address ?? '').toLowerCase().trim()
	if (!text) return null
	if (/\b(saudi|riyadh|jeddah|ksa)\b/u.test(text)) return 'ksa'
	if (US_STATE_ZIP.test(text)) return 'us'
	if (UK_POSTCODE.test(text)) return 'uk'
	const parts = text.split(/[\n,;]+/u)
	const last = (parts.at(-1) ?? '')
		.replace(/[\d.]/gu, '')
		.replace(/\s+/gu, ' ')
		.trim()
	return COUNTRY_NAMES.get(last) ?? null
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

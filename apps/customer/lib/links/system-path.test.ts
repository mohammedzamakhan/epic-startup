import { systemPathForLink } from './system-path'

describe('systemPathForLink', () => {
	it('drops the site language prefix from a claimed screen', () => {
		expect(systemPathForLink('https://acme.example.com/ar/profile')).toBe(
			'/profile',
		)
		expect(systemPathForLink('/zh/profile')).toBe('/profile')
		expect(systemPathForLink('https://acme.example.com/fr/profile?x=1')).toBe(
			'/profile',
		)
	})

	it('leaves everything else as it is', () => {
		expect(systemPathForLink('https://acme.example.com/profile')).toBe(
			'https://acme.example.com/profile',
		)
		expect(systemPathForLink('tenant-acme://profile')).toBe(
			'tenant-acme://profile',
		)
		expect(systemPathForLink('/xx/profile')).toBe('/xx/profile')
		expect(systemPathForLink('/ar/profiles')).toBe('/ar/profiles')
	})
})

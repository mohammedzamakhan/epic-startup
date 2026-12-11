import { spawnSync } from 'node:child_process'
import path from 'node:path'

const SCRIPT = path.join(__dirname, '..', 'scripts', 'generate-tenant.mjs')

function run(registryUrl: string) {
	return spawnSync(
		process.execPath,
		[SCRIPT, '--tenant', 'acme', '--registry', '--registry-url', registryUrl],
		{
			encoding: 'utf8',
			env: {
				...process.env,
				CUSTOMER_APP_PIPELINE_TOKEN: 'x'.repeat(40),
				CUSTOMER_APP_REGISTRY_URL: '',
			},
			timeout: 20_000,
		},
	)
}

describe('generate-tenant --registry', () => {
	it('refuses to send the pipeline token over plain http to a remote host', () => {
		const result = run('http://registry.example.invalid')
		expect(result.status).toBe(1)
		expect(result.stderr).toContain('must use https')
	})

	it('allows plain http for a local development host', () => {
		// Nothing listens on port 9: it gets as far as the request.
		const result = run('http://127.0.0.1:9')
		expect(result.status).toBe(1)
		expect(result.stderr).not.toContain('must use https')
		expect(result.stderr).toContain('Could not reach the registry')
	})
})

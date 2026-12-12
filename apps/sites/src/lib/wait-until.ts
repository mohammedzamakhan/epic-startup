/**
 * Keep work running after the response is sent. On Cloudflare the adapter
 * exposes the ExecutionContext as `locals.runtime.ctx`; a test or another
 * host may pass `locals.cfContext`. Without either the task runs unattended
 * (`void`), which a Worker may cut short, so callers only use it for work
 * that may be lost.
 */
type WaitUntil = (promise: Promise<unknown>) => void

export function runAfterResponse(locals: unknown, task: Promise<unknown>) {
	const context = locals as {
		cfContext?: { waitUntil?: WaitUntil }
		runtime?: { ctx?: { waitUntil?: WaitUntil } }
	}
	if (typeof context?.cfContext?.waitUntil === 'function') {
		context.cfContext.waitUntil(task)
		return
	}
	try {
		const ctx = context?.runtime?.ctx
		if (typeof ctx?.waitUntil === 'function') {
			ctx.waitUntil(task)
			return
		}
	} catch {
		// Newer Astro versions may throw from the runtime.ctx getter.
	}
	void task
}

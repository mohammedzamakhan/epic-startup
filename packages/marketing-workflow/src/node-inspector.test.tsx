import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { NodeInspector } from './node-inspector.tsx'

function renderPush(data: Record<string, unknown>) {
	return renderToStaticMarkup(
		<NodeInspector
			node={{ id: 'p1', type: 'action_push', position: { x: 0, y: 0 }, data }}
			onUpdateNodeData={() => {}}
			onSaveNodeData={() => {}}
			onDeleteNode={() => {}}
			onClose={() => {}}
		/>,
	)
}

describe('push step inspector', () => {
	it('ties each counter to its field and keeps the path left to right', () => {
		const html = renderPush({ title: 'Hi', body: 'New menu', path: '/menu' })
		expect(html).toContain('aria-describedby="pushTitle-count"')
		expect(html).toContain('aria-describedby="pushBody-count"')
		expect(html).toMatch(
			/id="pushPath"[^>]*dir="ltr"|dir="ltr"[^>]*id="pushPath"/,
		)
		expect(html).toContain('aria-describedby="pushPath-help"')
		expect(html).not.toContain('aria-invalid="true"')
	})

	it('shows merge tag and link errors next to their fields', () => {
		const html = renderPush({
			title: 'Hi {{name}}',
			body: 'x',
			path: 'https://elsewhere.test',
		})
		expect(html).toContain('aria-describedby="pushTitle-count pushTitle-error"')
		expect(html).toContain('id="pushTitle-error"')
		expect(html).toContain('Notifications cannot use merge tags')
		expect(html).toContain('aria-describedby="pushPath-error pushPath-help"')
		expect(html).toContain('The link must be a page of your site')
	})

	it('announces the characters left only near the limit', () => {
		expect(renderPush({ title: 'Hi', body: 'x' })).not.toContain(
			'characters left',
		)
		expect(renderPush({ title: 'a'.repeat(75), body: 'x' })).toContain(
			'characters left',
		)
	})
})

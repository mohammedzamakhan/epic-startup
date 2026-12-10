import { type Edge, type Node } from '@xyflow/react'
import { describe, expect, it } from 'vitest'
import { validateFlowCanvas } from './validation.ts'

describe('validateFlowCanvas', () => {
	it('rejects an empty canvas', () => {
		const validation = validateFlowCanvas([], [])
		expect(validation.valid).toBe(false)
		expect(validation.errors.some((error) => error.includes('Trigger'))).toBe(
			true,
		)
	})

	it('detects cyclic dependencies', () => {
		const nodes: Node[] = [
			{
				id: 't1',
				type: 'trigger',
				position: { x: 0, y: 0 },
				data: { triggerType: 'phone_verified' },
			},
			{
				id: 'd1',
				type: 'delay',
				position: { x: 0, y: 100 },
				data: { duration: 5, unit: 'minutes' },
			},
			{
				id: 'e1',
				type: 'action_email',
				position: { x: 0, y: 200 },
				data: { subject: 'Hi', bodyHtml: '<p>Hey</p>' },
			},
			{
				id: 's1',
				type: 'action_sms',
				position: { x: 0, y: 300 },
				data: { messageText: 'SMS' },
			},
		]
		const edges: Edge[] = [
			{ id: 'edge1', source: 't1', target: 'd1' },
			{ id: 'edge2', source: 'd1', target: 'e1' },
			{ id: 'edge3', source: 'e1', target: 's1' },
			{ id: 'edge4', source: 's1', target: 'd1' },
		]

		const validation = validateFlowCanvas(nodes, edges)
		expect(validation.valid).toBe(false)
		expect(validation.hasCycles).toBe(true)
		expect(
			validation.errors.some((error) => error.toLowerCase().includes('cycle')),
		).toBe(true)
	})

	it('detects missing trigger node', () => {
		const nodes: Node[] = [
			{
				id: 'd1',
				type: 'delay',
				position: { x: 0, y: 100 },
				data: { duration: 5, unit: 'minutes' },
			},
			{
				id: 'e1',
				type: 'action_email',
				position: { x: 0, y: 200 },
				data: { subject: 'Hi', bodyHtml: '<p>Hey</p>' },
			},
		]
		const edges: Edge[] = [{ id: 'edge1', source: 'd1', target: 'e1' }]

		const validation = validateFlowCanvas(nodes, edges)
		expect(validation.valid).toBe(false)
		expect(
			validation.errors.some((error) =>
				error.toLowerCase().includes('trigger'),
			),
		).toBe(true)
	})

	it('detects multiple trigger nodes', () => {
		const nodes: Node[] = [
			{
				id: 't1',
				type: 'trigger',
				position: { x: 0, y: 0 },
				data: { triggerType: 'phone_verified' },
			},
			{
				id: 't2',
				type: 'trigger',
				position: { x: 200, y: 0 },
				data: { triggerType: 'profile_completed' },
			},
			{
				id: 'e1',
				type: 'action_email',
				position: { x: 100, y: 200 },
				data: { subject: 'Hi', bodyHtml: '<p>Hey</p>' },
			},
		]
		const edges: Edge[] = [
			{ id: 'edge1', source: 't1', target: 'e1' },
			{ id: 'edge2', source: 't2', target: 'e1' },
		]

		const validation = validateFlowCanvas(nodes, edges)
		expect(validation.valid).toBe(false)
		expect(
			validation.errors.some((error) =>
				error.toLowerCase().includes('trigger'),
			),
		).toBe(true)
	})

	it('flags node-specific validation errors', () => {
		const nodes: Node[] = [
			{
				id: 't1',
				type: 'trigger',
				position: { x: 0, y: 0 },
				data: { triggerType: '' },
			},
			{
				id: 'd1',
				type: 'delay',
				position: { x: 0, y: 100 },
				data: { duration: 0, unit: '' },
			},
			{
				id: 'e1',
				type: 'action_email',
				position: { x: 0, y: 200 },
				data: { subject: '', bodyHtml: '' },
			},
			{
				id: 's1',
				type: 'action_sms',
				position: { x: 0, y: 300 },
				data: { messageText: 'a'.repeat(1601) },
			},
			{
				id: 'c1',
				type: 'condition',
				position: { x: 0, y: 400 },
				data: { field: '', operator: '' },
			},
		]

		const validation = validateFlowCanvas(nodes, [])
		expect(validation.valid).toBe(false)
		expect(validation.nodeErrors.t1).toBeDefined()
		expect(validation.nodeErrors.d1).toBeDefined()
		expect(validation.nodeErrors.e1).toBeDefined()
		expect(validation.nodeErrors.s1).toBeDefined()
		expect(validation.nodeErrors.c1).toBeDefined()
	})

	it('accepts a valid linear workflow', () => {
		const nodes: Node[] = [
			{
				id: 't1',
				type: 'trigger',
				position: { x: 0, y: 0 },
				data: { triggerType: 'phone_verified' },
			},
			{
				id: 'd1',
				type: 'delay',
				position: { x: 0, y: 100 },
				data: { duration: 1, unit: 'hours' },
			},
			{
				id: 'e1',
				type: 'action_email',
				position: { x: 0, y: 200 },
				data: { subject: 'Welcome', bodyHtml: '<p>Hi</p>' },
			},
		]
		const edges: Edge[] = [
			{ id: 'edge1', source: 't1', target: 'd1' },
			{ id: 'edge2', source: 'd1', target: 'e1' },
		]

		const validation = validateFlowCanvas(nodes, edges)
		expect(validation.valid).toBe(true)
		expect(validation.errors).toHaveLength(0)
	})
})

describe('push step', () => {
	const trigger: Node = {
		id: 't1',
		type: 'trigger',
		position: { x: 0, y: 0 },
		data: { triggerType: 'phone_verified' },
	}
	const edges: Edge[] = [{ id: 'e', source: 't1', target: 'p1' }]
	const push = (data: Record<string, unknown>): Node => ({
		id: 'p1',
		type: 'action_push',
		position: { x: 0, y: 100 },
		data,
	})

	it('accepts a title, a message and a site page', () => {
		const validation = validateFlowCanvas(
			[trigger, push({ title: 'Hi', body: 'New menu', path: '/menu' })],
			edges,
		)
		expect(validation.nodeErrors.p1 ?? []).toEqual([])
		expect(validation.valid).toBe(true)
	})

	it('flags merge tags, a missing message and an outside link', () => {
		const validation = validateFlowCanvas(
			[
				trigger,
				push({ title: 'Hi {{name}}', body: ' ', path: 'https://x.test' }),
			],
			edges,
		)
		expect(validation.valid).toBe(false)
		expect(validation.nodeErrors.p1).toEqual([
			'Notification message is required.',
			'Notifications cannot use merge tags such as {{name}}.',
			'The link must be a page of your site, starting with /.',
		])
	})
})

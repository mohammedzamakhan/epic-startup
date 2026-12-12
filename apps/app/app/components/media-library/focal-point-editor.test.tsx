// @vitest-environment jsdom

import { i18n } from '@lingui/core'
import { I18nProvider } from '@lingui/react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { FocalPointEditor } from './focal-point-editor.tsx'

beforeAll(() => {
	i18n.load('en', {})
	i18n.activate('en')
})

type Props = Parameters<typeof FocalPointEditor>[0]

function setup(props: Partial<Props> = {}) {
	const onSave = vi.fn()
	const element = (next: Partial<Props>) => (
		<I18nProvider i18n={i18n}>
			<FocalPointEditor
				url="/resources/images?mediaId=abc"
				focal={null}
				readOnly={false}
				saving={false}
				onSave={onSave}
				{...next}
			/>
		</I18nProvider>
	)
	const view = render(element(props))
	return {
		onSave,
		rerender: (next: Partial<Props>) => view.rerender(element(next)),
	}
}

describe('FocalPointEditor', () => {
	it('moves the point with the labelled sliders, announces it, and saves it', async () => {
		const { onSave } = setup()
		const left = screen.getByLabelText('Left to right')
		const top = screen.getByLabelText('Top to bottom')
		fireEvent.change(left, { target: { value: '0' } })
		fireEvent.change(top, { target: { value: '0' } })
		// The position is read out in a polite live region, once moving pauses.
		await waitFor(() =>
			expect(screen.getByRole('status').textContent).toBe(
				'0% from the left, 0% from the top',
			),
		)
		await userEvent.click(screen.getByRole('button', { name: 'Save focus' }))
		expect(onSave).toHaveBeenCalledWith({ x: 0, y: 0 })
	})

	it('moves with the arrow keys and announces each move', async () => {
		setup()
		const frame = screen.getByRole('application', { name: 'Crop focus' })
		frame.focus()
		await userEvent.keyboard('{ArrowLeft}{ArrowLeft}{ArrowUp}')
		await waitFor(() =>
			expect(screen.getByRole('status').textContent).toBe(
				'40% from the left, 45% from the top',
			),
		)
	})

	it('labels the frame and ties the help text to it', () => {
		setup()
		const frame = screen.getByRole('application', { name: 'Crop focus' })
		const help = document.getElementById(
			frame.getAttribute('aria-describedby') ?? '',
		)
		expect(help?.textContent).toMatch(/drag/i)
	})

	it('offers no controls to someone who cannot edit', () => {
		setup({ readOnly: true })
		expect(screen.queryByLabelText('Left to right')).toBeNull()
		expect(screen.queryByRole('button', { name: 'Save focus' })).toBeNull()
	})

	it('resets to the centre', async () => {
		const { onSave } = setup({ focal: { x: 0.1, y: 0.2 } })
		await userEvent.click(
			screen.getByRole('button', { name: 'Reset to centre' }),
		)
		expect(onSave).toHaveBeenCalledWith(null)
	})

	it('announces nothing on mount', async () => {
		setup({ focal: { x: 0.2, y: 0.3 } })
		await new Promise((resolve) => setTimeout(resolve, 500))
		expect(screen.getByRole('status').textContent).toBe('')
	})

	it('keeps an unsaved point when the same saved point comes back as a new object', async () => {
		const { rerender } = setup({ focal: { x: 0.5, y: 0.5 } })
		fireEvent.change(screen.getByLabelText('Left to right'), {
			target: { value: '10' },
		})
		// A revalidation hands an equal point in a new object.
		rerender({ focal: { x: 0.5, y: 0.5 } })
		expect(
			(screen.getByLabelText('Left to right') as HTMLInputElement).value,
		).toBe('10')
		// A really different saved point, or another photo, resets it.
		rerender({ focal: { x: 0.9, y: 0.5 } })
		expect(
			(screen.getByLabelText('Left to right') as HTMLInputElement).value,
		).toBe('90')
		fireEvent.change(screen.getByLabelText('Left to right'), {
			target: { value: '10' },
		})
		rerender({
			focal: { x: 0.9, y: 0.5 },
			url: '/resources/images?mediaId=xyz',
		})
		expect(
			(screen.getByLabelText('Left to right') as HTMLInputElement).value,
		).toBe('90')
	})
})

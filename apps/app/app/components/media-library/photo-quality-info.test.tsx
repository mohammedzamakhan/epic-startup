// @vitest-environment jsdom

import { i18n } from '@lingui/core'
import { I18nProvider } from '@lingui/react'
import { render, screen } from '@testing-library/react'
import { type ReactNode } from 'react'
import { beforeAll, describe, expect, it } from 'vitest'
import { PhotoQualityInfo, QualityBadge } from './photo-quality-info.tsx'

beforeAll(() => {
	i18n.load('en', {})
	i18n.activate('en')
})

const wrap = (node: ReactNode) =>
	render(<I18nProvider i18n={i18n}>{node}</I18nProvider>)

describe('QualityBadge', () => {
	it('describes the score, the verdict and the issues to a screen reader', () => {
		wrap(
			<QualityBadge
				photo={{ qualityScore: 31, qualityIssues: ['blurry'], analyzed: true }}
			/>,
		)
		expect(
			screen.getByText(
				'Photo quality 31 out of 100, needs a better photo: Blurry',
			),
		).toHaveClass('sr-only')
	})

	it('shows nothing for a photo with no score and no issue', () => {
		const { container } = wrap(
			<QualityBadge
				photo={{ qualityScore: null, qualityIssues: [], analyzed: false }}
			/>,
		)
		expect(container).toBeEmptyDOMElement()
	})
})

describe('PhotoQualityInfo while a photo waits', () => {
	const waiting = { qualityScore: null, qualityIssues: [], analyzed: false }
	const show = (waitReason: 'queued' | 'no_model' | 'limited') =>
		wrap(
			<PhotoQualityInfo
				photo={waiting}
				waitReason={waitReason}
				canFix={false}
				onFix={() => {}}
			/>,
		)

	it('says scoring is not set up when there is no model', () => {
		show('no_model')
		expect(screen.getByText(/not set up/)).toBeInTheDocument()
	})

	it('says the day’s checks are used up at the limit', () => {
		show('limited')
		expect(screen.getByText(/used up/)).toBeInTheDocument()
	})

	it('says a score is coming otherwise', () => {
		show('queued')
		expect(screen.getByText(/few minutes/)).toBeInTheDocument()
	})
})

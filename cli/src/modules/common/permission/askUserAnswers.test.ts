import { describe, expect, it } from 'vitest'
import { formatAskUserAnswersJson, mapAskUserAnswers, mapNativeAskUserAnswers } from './askUserAnswers'

const INPUT = {
    questions: [
        {
            id: 'deploy-target',
            question: 'Deploy to which environment?',
            header: 'Deploy',
            options: [
                { label: 'Staging (Recommended)', description: 'safe' },
                { label: 'Production', description: 'live' }
            ]
        },
        {
            id: 'notes',
            question: 'Anything else?',
            options: [{ label: 'No' }]
        },
        {
            id: 'free',
            question: 'Branch name?'
        }
    ]
}

describe('mapAskUserAnswers', () => {
    it('maps index-keyed labels onto per-question ids', () => {
        const answers = mapAskUserAnswers(INPUT, {
            '0': ['Staging (Recommended)'],
            '1': ['No']
        })
        expect(answers).toEqual([
            { id: 'deploy-target', selected: ['Staging (Recommended)'] },
            { id: 'notes', selected: ['No'] },
            { id: 'free', selected: [] }
        ])
    })

    it('splits free-text Other answers into custom', () => {
        const answers = mapAskUserAnswers(INPUT, {
            '0': ['Production'],
            '2': ['feature/ask-user']
        })
        expect(answers[0]).toEqual({ id: 'deploy-target', selected: ['Production'] })
        expect(answers[2]).toEqual({ id: 'free', selected: [], custom: 'feature/ask-user' })
        expect(formatAskUserAnswersJson(answers)).toBe(JSON.stringify({ answers }))
    })

    it('treats a non-label value on an option question as custom', () => {
        const answers = mapAskUserAnswers(INPUT, { '0': ['Staging (Recommended)', 'use staging box 2'] })
        expect(answers[0]).toEqual({
            id: 'deploy-target',
            selected: ['Staging (Recommended)'],
            custom: 'use staging box 2'
        })
    })

    it('falls back to index ids when questions carry no id', () => {
        const answers = mapAskUserAnswers(
            { questions: [{ question: 'Proceed?' }] },
            { '0': ['yes'] }
        )
        expect(answers).toEqual([{ id: "0", selected: [], custom: "yes" }])
    })

    it('accepts nested {answers} payloads (request_user_input dialect)', () => {
        const answers = mapAskUserAnswers(INPUT, {
            '0': { answers: ['Staging (Recommended)'] }
        })
        expect(answers[0]).toEqual({ id: 'deploy-target', selected: ['Staging (Recommended)'] })
    })

    it('maps multi-select and preserves question order with sparse keys', () => {
        const answers = mapAskUserAnswers(INPUT, {
            '0': ['Production', 'Staging (Recommended)']
        })
        expect(answers[0]?.selected).toEqual(['Production', 'Staging (Recommended)'])
        expect(answers[1]).toEqual({ id: 'notes', selected: [] })
    })

    it('ignores empty/whitespace values', () => {
        const answers = mapAskUserAnswers(INPUT, { '0': ['  '] })
        expect(answers[0]).toEqual({ id: 'deploy-target', selected: [] })
    })

    it('tolerates malformed input', () => {
        expect(mapAskUserAnswers(null, { '0': ['x'] })).toEqual([])
        expect(mapAskUserAnswers({ questions: 'nope' }, {})).toEqual([])
    })
})

describe('mapNativeAskUserAnswers', () => {
    const marker = '__berry_dsh_ask_user_v1'
    const padded = '  蓝  色\t'
    const option = '蓝  色'
    const input = {
        questions: [
            { id: 'single', options: [{ label: option }, { label: padded }] },
            { id: 'skip', options: [{ label: option }] },
            { id: 'multi', multiSelect: true, options: [{ label: option }, { label: padded }] },
            { id: 'exact', options: [{ label: padded }] }
        ]
    }

    it('distinguishes identical custom text, exact labels and per-question skips', () => {
        const { answers, completedAnswers } = mapNativeAskUserAnswers(input, {
            '0': [option, padded],
            '1': [option], // Deliberately absent in the authoritative batch.
            [marker]: [JSON.stringify({
                '0': { selected: [padded], custom: option },
                '2': { selected: [padded, option, 'unknown option'], custom: option },
                '3': { selected: [padded], custom: ' \n ' }
            })]
        })
        expect(answers).toEqual([
            { id: 'single', selected: [], custom: option },
            { id: 'skip', selected: [] },
            { id: 'multi', selected: [padded, option], custom: option },
            { id: 'exact', selected: [padded] }
        ])
        expect(completedAnswers).toEqual({
            '0': [option], '1': [], '2': [padded, option, option], '3': [padded],
            [marker]: [JSON.stringify({
                '0': { selected: [], custom: option },
                '1': { selected: [] },
                '2': { selected: [padded, option], custom: option },
                '3': { selected: [padded] }
            })]
        })
    })

    it('recovers exact or unambiguous padded labels from older clients', () => {
        const { answers } = mapNativeAskUserAnswers(input, {
            '0': { answers: [option, padded] }, // Exact unpadded label wins.
            '2': { answers: [padded, '  user text  '] },
            '3': { answers: [option] } // Only the padded option exists.
        })
        expect(answers).toEqual([
            { id: 'single', selected: [option] },
            { id: 'skip', selected: [] },
            { id: 'multi', selected: [padded], custom: 'user text' },
            { id: 'exact', selected: [padded] }
        ])
    })

    it('does not treat invalid explicit selections or disabled custom text as answers', () => {
        expect(mapNativeAskUserAnswers({ questions: [{ options: [{ label: 'A' }], allowFreeText: false }] }, {
            [marker]: [JSON.stringify({ '0': { selected: [true, 'Z'], custom: 'A' } })]
        }).answers).toEqual([{ id: '0', selected: [] }])
        expect(mapNativeAskUserAnswers(input, { '0': [option], [marker]: ['invalid JSON'] }).answers[0])
            .toEqual({ id: 'single', selected: [] })
    })
})

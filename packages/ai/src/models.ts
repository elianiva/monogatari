/** One model the admin can pick for stories and reading. */
export type StoryModel = { readonly id: string; readonly name: string }

export type StoryProvider = {
  readonly provider: 'openrouter' | 'gemini' | 'opencode-go' | 'subq' | 'custom'
  readonly name: string
  readonly models: ReadonlyArray<StoryModel>
}

/** The models to pick from, by provider, in the order Auto tries the providers. */
export const STORY_MODELS: ReadonlyArray<StoryProvider> = [
  {
    provider: 'openrouter',
    name: 'OpenRouter',
    models: [{ id: 'deepseek/deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash' }],
  },
  {
    provider: 'gemini',
    name: 'Gemini',
    models: [
      { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
      { id: 'gemini-3.6-flash', name: 'Gemini 3.6 Flash' },
      { id: 'gemini-3.5-flash', name: 'Gemini 3.5 Flash' },
    ],
  },
  {
    provider: 'opencode-go',
    name: 'OpenCode Go',
    models: [{ id: 'longcat-2.5-free', name: 'LongCat 2.5 Free' }],
  },
  { provider: 'subq', name: 'SubQ', models: [{ id: 'subq-savant-1.4', name: 'SubQ Savant 1.4' }] },
  {
    provider: 'custom',
    name: 'Custom proxy',
    models: [{ id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' }],
  },
]

/** Lists the models the admin can pick, grouped by provider, for the Settings screen. */
export const storyModels = (): ReadonlyArray<StoryProvider> => STORY_MODELS

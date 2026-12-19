import { Schema } from 'effect'
import { Head, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { styles } from '../styles.ts'

export const SpeakMessage = UiSchema.TaggedEnum({})

/** The Speak page: practice with the voice tutor. The tutor Worker owns it. */
export const Speak = Html.component({
  name: 'Speak',
  props: Schema.Struct({}),
  model: Schema.Struct({}),
  message: SpeakMessage,
}).make({
  init: () => ({}),
  update: {},
  head: () => [Head.title('Speak')],
  view: (h) =>
    h.main
      .class(styles.page, styles.narrow)
      .children(h.h1.children(h.span.class(styles.kana).children('はなす'), 'Speak')),
})

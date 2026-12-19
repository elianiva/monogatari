import { Schema } from 'effect'
import { Head, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { styles } from '../styles.ts'

export const RoomMessage = UiSchema.TaggedEnum({})

/** The Room page: the shared table. The Room Worker owns the real scene. */
export const Room = Html.component({
  name: 'Room',
  props: Schema.Struct({}),
  model: Schema.Struct({}),
  message: RoomMessage,
}).make({
  init: () => ({}),
  update: {},
  head: () => [Head.title('Room')],
  view: (h) =>
    h.main
      .class(styles.page, styles.narrow)
      .children(h.h1.children(h.span.class(styles.kana).children('へや'), 'Room')),
})

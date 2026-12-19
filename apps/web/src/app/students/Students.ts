import { Effect, Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { StudentsList, WebRpc } from '../queries.ts'
import { AppRoute } from '../routes.ts'
import { initials, styles, tones } from '../styles.ts'

export const StudentsMessage = UiSchema.TaggedEnum({
  UpdatedNewName: { value: Schema.String },
  SubmittedAdd: {},
  AddedStudent: { id: Schema.Int },
  FailedAdd: { message: Schema.String },
})

export const StudentsEvents = UiSchema.TaggedEnum({
  OpenStudent: { id: Schema.Int },
})

/** `studentsAdd`: the admin adds a student by name, or finds the existing one. */
export class StudentsAdd extends Command.Service<StudentsAdd>()('web/StudentsAdd', {
  args: { name: Schema.String },
  success: StudentsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const rpc = yield* WebRpc
      return ({ name }) =>
        rpc.studentsAdd({ name }).pipe(
          Effect.match({
            onSuccess: (student) => StudentsMessage.AddedStudent({ id: student.id }),
            onFailure: (error) => StudentsMessage.FailedAdd({ message: error.message }),
          }),
        )
    }),
  )
}

export const StudentsPage = Html.component({
  name: 'Students',
  props: Schema.Struct({}),
  model: Schema.Struct({ newName: Schema.String, error: Schema.String }),
  message: StudentsMessage,
  events: StudentsEvents,
  queries: { students: { query: StudentsList, args: () => ({}) } },
}).make({
  init: () => ({ newName: '', error: '' }),
  update: {
    UpdatedNewName: ($, { value }) => $.evolve({ newName: value, error: '' }),
    SubmittedAdd: ($) =>
      $.evolve({ error: '' }).run(StudentsAdd.make({ name: $.model.newName.trim() })),
    AddedStudent: ($) => $.evolve({ newName: '' }),
    FailedAdd: ($, { message }) => $.evolve({ error: message }),
  },
  view: (h, model) =>
    h.main.class(styles.page).children(
      h.div.class(styles.pageHead).children(
        h.h1.children(h.span.class(styles.kana).children('せいと'), 'Students'),
        h.form
          .class(styles.inlineAdd)
          .on('submit', StudentsMessage.SubmittedAdd())
          .children(
            h.input
              .attr('placeholder', 'New student')
              .attr('aria-label', 'New student')
              .class(styles.input)
              .value(model.newName)
              .on('input', ({ value }) => StudentsMessage.UpdatedNewName({ value })),
            h.button
              .attr('type', 'submit')
              .class(styles.btn, styles.btnPrimary)
              .disabled(model.newName.trim().length === 0)
              .children('Add'),
          ),
      ),
      model.error !== ''
        ? h.p.attr('role', 'alert').class(styles.formError).children(model.error)
        : null,
      AsyncResult.match(h.queries.students, {
        onInitial: () => h.p('Loading…'),
        onFailure: () => h.p.attr('role', 'alert').children('Could not load the students.'),
        onSuccess: ({ value }) =>
          value.length === 0
            ? h.div.class(styles.empty).children('No students yet.')
            : h.div.class(styles.wall).children(
                value.map((student, index) =>
                  h.a
                    .key(String(student.id))
                    .attr('href', AppRoute.Student.href({ params: { id: String(student.id) } }))
                    .class(styles.miniCard, tones[index % 6] ?? '')
                    .children(
                      h.span.class(styles.miniPhoto).children(initials(student.name)),
                      h.span.class(styles.miniRead).children(student.reading),
                      h.span.class(styles.miniName).children(student.name),
                      h.span
                        .class(styles.miniSub)
                        .children(h.span.class(styles.miniChip).children(student.level)),
                    ),
                ),
              ),
      }),
    ),
})

export const Students = StudentsPage.pipe(
  Component.provide(
    Layer.mergeAll(StudentsList.layer, StudentsAdd.layer).pipe(Layer.provide(WebRpc.layer)),
  ),
)

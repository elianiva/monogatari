import { Effect, Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { WebRpc, GetProfile, ProfileResult } from '../queries.ts'
import { ProfileEdit } from '@monogatari/rpc'
import { AppRoute } from '../routes.ts'
import { initials, styles } from '../styles.ts'

export const ProfileMessage = UiSchema.TaggedEnum({
  UpdatedName: { value: Schema.String },
  UpdatedReading: { value: Schema.String },
  UpdatedLevel: { value: Schema.String },
  UpdatedGoals: { value: Schema.String },
  SubmittedForm: {},
  SucceededSave: { profile: ProfileResult },
  FailedSave: { message: Schema.String },
  ClickedDelete: {},
  ConfirmedDelete: {},
  Deleted: {},
  FailedDelete: { message: Schema.String },
})

export const ProfileEvents = UiSchema.TaggedEnum({
  Saved: { name: Schema.String },
  Deleted: {},
})

export class SaveProfile extends Command.Service<SaveProfile>()('web/SaveProfile', {
  args: { id: Schema.Int, edit: ProfileEdit },
  success: ProfileMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const rpc = yield* WebRpc
      return ({ id, edit }) =>
        rpc.profileSave({ id, edit }).pipe(
          Effect.match({
            onSuccess: (profile) => ProfileMessage.SucceededSave({ profile }),
            onFailure: (error) => ProfileMessage.FailedSave({ message: error.message }),
          }),
        )
    }),
  )
}

export class DeleteStudent extends Command.Service<DeleteStudent>()('web/DeleteStudent', {
  args: { id: Schema.Int },
  success: ProfileMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const rpc = yield* WebRpc
      return ({ id }) =>
        rpc.studentsDelete({ id }).pipe(
          Effect.as(ProfileMessage.Deleted()),
          Effect.catch((error) =>
            Effect.succeed(ProfileMessage.FailedDelete({ message: error.message })),
          ),
        )
    }),
  )
}

const LEVELS = [
  'Low N5',
  'Mid N5',
  'High N5',
  'Low N4',
  'Mid N4',
  'High N4',
  'Low N3',
  'Mid N3',
  'High N3',
  'Low N2',
  'Mid N2',
  'High N2',
  'Low N1',
  'Mid N1',
  'High N1',
] as const

const OUTCOME_MARK: Readonly<Record<string, string>> = {
  correct: '✓',
  self_corrected: '↺',
  needed_help: '?',
  missed: '✕',
}

export const ProfilePage = Html.component({
  name: 'Profile',
  props: Schema.Struct({
    id: Schema.optionalKey(Schema.Int),
    admin: Schema.Boolean,
  }),
  model: Schema.Struct({
    name: Schema.String,
    reading: Schema.String,
    level: Schema.String,
    goals: Schema.String,
    error: Schema.String,
    loaded: Schema.NullOr(ProfileResult),
  }),
  message: ProfileMessage,
  events: ProfileEvents,
  queries: {
    profile: {
      query: GetProfile,
      args: ({ props }) => (props.id === undefined ? {} : { id: props.id }),
    },
  },
}).make({
  init: () => ({ name: '', reading: '', level: '', goals: '', error: '', loaded: null }),
  update: {
    UpdatedName: ($, { value }) => $.evolve({ name: value, error: '' }),
    UpdatedReading: ($, { value }) => $.evolve({ reading: value }),
    UpdatedLevel: ($, { value }) => $.evolve({ level: value }),
    UpdatedGoals: ($, { value }) => $.evolve({ goals: value }),
    SubmittedForm: ($) => {
      const loaded = $.model.loaded
      if (loaded === null) return $.model
      return $.evolve({ error: '' }).run(
        SaveProfile.make({
          id: loaded.student.id,
          edit: {
            name: $.model.name,
            reading: $.model.reading,
            level: $.model.level,
            goals: $.model.goals,
          },
        }),
      )
    },
    SucceededSave: ($, { profile }) =>
      $.evolve({ loaded: profile, error: '' }).emit(
        ProfileEvents.Saved({ name: profile.student.name }),
      ),
    FailedSave: ($, { message }) => $.evolve({ error: message }),
    ClickedDelete: ($) => {
      const loaded = $.model.loaded
      if (loaded === null) return $.model
      return $.run(DeleteStudent.make({ id: loaded.student.id }))
    },
    ConfirmedDelete: ($) => {
      const loaded = $.model.loaded
      if (loaded === null) return $.model
      return $.run(DeleteStudent.make({ id: loaded.student.id }))
    },
    Deleted: ($) => $.emit(ProfileEvents.Deleted()),
    FailedDelete: ($, { message }) => $.evolve({ error: message }),
  },
  view: (h, model) =>
    h.main.class(styles.page, styles.narrow).children(
      h.props.admin
        ? h.a.attr('href', AppRoute.Students.href()).class(styles.back).children('← Students')
        : null,
      AsyncResult.match(h.queries.profile, {
        onInitial: () => h.p('Loading…'),
        onFailure: () => h.p.attr('role', 'alert').children('Could not load this profile.'),
        onSuccess: ({ value }) => {
          const student = value.student
          const shown = model.loaded === null ? student : model.loaded.student
          const notes = model.loaded === null ? value.notes : model.loaded.notes
          return h.div.class(styles.profile).children(
            h.form
              .class(styles.profileForm)
              .on('submit', ProfileMessage.SubmittedForm())
              .children(
                h.div
                  .class(styles.idcard)
                  .children(
                    h.div
                      .class(styles.idcardBand)
                      .children(
                        h.b.children('学生証'),
                        h.span.children('Student card'),
                        h.span
                          .class(styles.mono)
                          .children(`No. ${String(student.id).padStart(4, '0')}`),
                      ),
                    h.div
                      .class(styles.idcardBody)
                      .children(
                        h.span
                          .class(styles.idcardPhoto)
                          .children(initials(model.name === '' ? shown.name : model.name)),
                        h.div
                          .class(styles.idcardMain)
                          .children(
                            h.ruby
                              .class(styles.idcardName)
                              .children(
                                h.span.children(model.name === '' ? shown.name : model.name),
                                h.rt.children(model.reading),
                              ),
                            h.p.class(styles.idcardGoals).children(model.goals),
                          ),
                        h.span
                          .class(styles.hanko)
                          .children(model.level === '' ? shown.level : model.level),
                      ),
                  ),
                h.div.class(styles.card, styles.form).children(
                  h.div.class(styles.row).children(
                    h.label.class(styles.field).children(
                      h.span.class(styles.label).children('Name'),
                      h.input
                        .attr('required', '')
                        .class(styles.input)
                        .value(model.name)
                        .on('input', ({ value }) => ProfileMessage.UpdatedName({ value })),
                    ),
                    h.label.class(styles.field).children(
                      h.span.class(styles.label).children('How do you say it?'),
                      h.input
                        .attr('lang', 'ja')
                        .attr('placeholder', 'ブディ')
                        .class(styles.input)
                        .value(model.reading)
                        .on('input', ({ value }) => ProfileMessage.UpdatedReading({ value })),
                    ),
                  ),
                  h.label.class(styles.field).children(
                    h.span.class(styles.label).children('Level'),
                    h.select
                      .class(styles.select)
                      .value(model.level)
                      .on('change', ({ value }) => ProfileMessage.UpdatedLevel({ value }))
                      .children(
                        LEVELS.map((level) => h.option.attr('value', level).children(level)),
                      ),
                  ),
                  h.label.class(styles.field).children(
                    h.span.class(styles.label).children('Goals'),
                    h.textarea
                      .attr('rows', '3')
                      .attr('placeholder', 'Casual talk, past tense')
                      .class(styles.textarea)
                      .value(model.goals)
                      .on('input', ({ value }) => ProfileMessage.UpdatedGoals({ value })),
                  ),
                  model.error !== ''
                    ? h.p.attr('role', 'alert').class(styles.formError).children(model.error)
                    : null,
                  h.div
                    .class(styles.formFoot)
                    .children(
                      h.button
                        .attr('type', 'submit')
                        .class(styles.btn, styles.btnPrimary)
                        .children('Save'),
                    ),
                ),
              ),
            notes.length > 0
              ? h.section.class(styles.notes).children(
                  h.h2.children(h.span.class(styles.kana).children('きろく'), 'Practice'),
                  h.ul.children(
                    notes.map((note) =>
                      h.li
                        .key(String(note.id))
                        .class(styles.note, styles.noteOutcome(note.outcome))
                        .children(
                          h.span
                            .class(styles.noteMark)
                            .attr('data-mark', OUTCOME_MARK[note.outcome] ?? '•'),
                          h.span
                            .class(styles.noteBody)
                            .children(
                              h.b.children(note.target),
                              note.note !== '' ? h.span.children(note.note) : null,
                            ),
                          h.span.class(styles.noteWhen).children(note.at.slice(0, 10)),
                        ),
                    ),
                  ),
                )
              : null,
            h.props.admin
              ? h.div
                  .class(styles.after)
                  .children(
                    h.button
                      .attr('type', 'button')
                      .class(styles.btn, styles.btnDanger)
                      .on('click', ProfileMessage.ClickedDelete())
                      .children('Delete student'),
                  )
              : null,
          )
        },
      }),
    ),
})

export const Profile = ProfilePage.pipe(
  Component.provide(
    Layer.mergeAll(GetProfile.layer, SaveProfile.layer, DeleteStudent.layer).pipe(
      Layer.provideMerge(WebRpc.layer),
    ),
  ),
)

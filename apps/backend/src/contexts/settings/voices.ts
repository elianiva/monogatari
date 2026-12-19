import type { VoiceOption } from '@monogatari/rpc'

/**
 * Gemini's prebuilt voices with Google's one-word description. The settings
 * form shows them in this order.
 */
export const GEMINI_VOICES: ReadonlyArray<VoiceOption> = [
  { id: 'Zephyr', label: 'Bright' },
  { id: 'Puck', label: 'Upbeat' },
  { id: 'Charon', label: 'Informative' },
  { id: 'Kore', label: 'Firm' },
  { id: 'Fenrir', label: 'Excitable' },
  { id: 'Leda', label: 'Youthful' },
  { id: 'Orus', label: 'Firm' },
  { id: 'Aoede', label: 'Breezy' },
  { id: 'Callirrhoe', label: 'Easy-going' },
  { id: 'Autonoe', label: 'Bright' },
  { id: 'Enceladus', label: 'Breathy' },
  { id: 'Iapetus', label: 'Clear' },
  { id: 'Umbriel', label: 'Easy-going' },
  { id: 'Algieba', label: 'Smooth' },
  { id: 'Despina', label: 'Smooth' },
  { id: 'Erinome', label: 'Clear' },
  { id: 'Algenib', label: 'Gravelly' },
  { id: 'Rasalgethi', label: 'Informative' },
  { id: 'Laomedeia', label: 'Upbeat' },
  { id: 'Achernar', label: 'Soft' },
  { id: 'Alnilam', label: 'Firm' },
  { id: 'Schedar', label: 'Even' },
  { id: 'Gacrux', label: 'Mature' },
  { id: 'Pulcherrima', label: 'Forward' },
  { id: 'Achird', label: 'Friendly' },
  { id: 'Zubenelgenubi', label: 'Casual' },
  { id: 'Vindemiatrix', label: 'Gentle' },
  { id: 'Sadachbia', label: 'Lively' },
  { id: 'Sadaltager', label: 'Knowledgeable' },
  { id: 'Sulafat', label: 'Warm' },
]

/** Popular Japanese voices in Fish Audio's library. */
export const FISH_VOICES: ReadonlyArray<VoiceOption> = [
  { id: '5161d41404314212af1254556477c17d', label: '元気な女性 · Cheerful, female' },
  { id: '46745543e52548238593a3962be77e3a', label: 'ふうか · Energetic, female' },
  { id: 'b2d9d8db057042688a5e318b8f405bc2', label: 'きょうこ · Calm teacher, female' },
  { id: '0089dce5fefb4c6ba9b9f2f0debe1ddc', label: '落ち着いた女性 · Calm, female' },
  { id: '297a6fd278df47c3b9da9bfdf55ac89a', label: 'さとる · Calm, male' },
  { id: '45c5d3723c9c42f598e4776dcfd5f02d', label: '落ち着いた男性 · Calm, male' },
]

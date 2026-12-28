// Аспекты отзывов (решения.md 3.6, 2.9) и их русские формы: склеивать фразу из label нельзя из-за падежей.
// label — именительный; acc — «хвалят что / за что»; about — «о чём»
export const ASPECTS = {
  plot: { label: 'Сюжет', acc: 'сюжет', about: 'о сюжете' },
  characters: { label: 'Персонажи', acc: 'персонажей', about: 'о персонажах' },
  style: { label: 'Стиль', acc: 'стиль', about: 'о стиле' },
  pace: { label: 'Темп', acc: 'темп', about: 'о темпе' },
  ending: { label: 'Концовка', acc: 'концовку', about: 'о концовке' },
  world: { label: 'Мир и атмосфера', acc: 'мир и атмосферу', about: 'о мире и атмосфере' },
  clarity: { label: 'Подача', acc: 'подачу', about: 'о подаче' },
  usefulness: { label: 'Практическая польза', acc: 'практическую пользу', about: 'о практической пользе' },
  depth: { label: 'Глубина', acc: 'глубину', about: 'о глубине' },
  accuracy: { label: 'Достоверность', acc: 'достоверность', about: 'о достоверности' },
  relevance: { label: 'Актуальность', acc: 'актуальность', about: 'об актуальности' },
  author_view: { label: 'Позиция автора', acc: 'позицию автора', about: 'о позиции автора' },
  engagement: { label: 'Увлекательность', acc: 'увлекательность', about: 'об увлекательности' },
  editing: { label: 'Редактура', acc: 'редактуру', about: 'о редактуре' },
  illustrations: { label: 'Иллюстрации', acc: 'иллюстрации', about: 'об иллюстрациях' },
  edition: { label: 'Качество издания', acc: 'качество издания', about: 'о качестве издания' },
}

// по каким аспектам можно отбирать книги — параметр praise (2.9)
export const PRAISE_ASPECTS = [
  'plot', 'characters', 'style', 'pace', 'ending', 'world',
  'clarity', 'usefulness', 'depth', 'author_view', 'engagement', 'illustrations',
]

export const aspectLabel = (aspect) => ASPECTS[aspect]?.label ?? aspect

// Настоящий API (backend/README.md). Формы ответов — как описано в ./index.js
import { request } from './http.js'

const enc = encodeURIComponent

// ——— Вход ———
export const register = (body) => request('/auth/register', { method: 'POST', body })
export const login = (body) => request('/auth/login', { method: 'POST', body })
export const getMe = () => request('/auth/me').then((r) => r.user)

// ——— Книги ———
export const getSections = () => request('/sections')
export const getBooks = (params = {}) => request('/books', { params })
export const getBook = (id) => request(`/books/${enc(id)}`)
export const getSimilarBooks = (id, { limit = 12 } = {}) => request(`/books/${enc(id)}/similar`, { params: { limit } })
export const getRecommendations = ({ limit = 16 } = {}) => request('/recommendations', { params: { limit } })
export const getReviews = (id, { limit = 4, offset = 0 } = {}) => request(`/books/${enc(id)}/reviews`, { params: { limit, offset } })
export const getFit = (id) => request(`/books/${enc(id)}/fit`)
// books и weights — массивы, в адрес уходят через запятую
export const getMix = ({ books, weights, text, limit = 12 }, { signal } = {}) =>
  request('/mix', { params: { books, weights, text, limit }, signal })

// ——— Поиск ———
export const searchBooks = ({ q, section, year, rating, praise, hideRead, limit = 20, offset = 0 }, { signal } = {}) =>
  request('/search', { params: { q, section, year, rating, praise, hideRead, limit, offset }, signal })
export const suggestBooks = (q, { signal } = {}) => request('/search/suggest', { params: { q }, signal })

// ——— Онбординг ———
export const getOnboardingRound = () => request('/onboarding/next-round')
export const sendOnboardingAnswers = (body) => request('/onboarding/answers', { method: 'POST', body })

// ——— Мои действия с книгой ———
export const setRating = (bookId, value) =>
  value ? request(`/me/ratings/${enc(bookId)}`, { method: 'PUT', body: { value } }) : request(`/me/ratings/${enc(bookId)}`, { method: 'DELETE' })
export const setShelf = (bookId, shelf) =>
  shelf ? request(`/me/shelves/${enc(bookId)}`, { method: 'PUT', body: { shelf } }) : request(`/me/shelves/${enc(bookId)}`, { method: 'DELETE' })
export const setHidden = (bookId, hidden) => request(`/me/hidden/${enc(bookId)}`, { method: hidden ? 'PUT' : 'DELETE' })

// ——— Кабинет ———
export const getShelves = ({ shelf, limit, offset } = {}) => request('/me/shelves', { params: { shelf, limit, offset } })
export const getRatings = ({ limit, offset } = {}) => request('/me/ratings', { params: { limit, offset } })
export const getHidden = ({ limit, offset } = {}) => request('/me/hidden', { params: { limit, offset } })
export const getTaste = () => request('/me/taste')
export const updateTaste = (body) => request('/me/taste', { method: 'PATCH', body })
export const getStats = (year) => request('/me/stats', { params: { year } })
export const setGoal = (body) => request('/me/goal', { method: 'PUT', body })
export const updateProfile = (body) => request('/me/profile', { method: 'PATCH', body }).then((r) => r.user)
export const deleteAccount = (password) => request('/me', { method: 'DELETE', body: { password } })

// ——— Неявные сигналы ———
export const sendEvents = (events, { keepalive } = {}) => request('/me/events', { method: 'POST', body: { events }, keepalive })

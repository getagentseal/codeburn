import type { Format, FormatName } from '../types.js'

export const FORMATS: Record<FormatName, Format> = {
  wide: { key: 'wide', name: 'Wide', ratio: '16:9', W: 1600, H: 900, top: 0, tall: false, videoWidth: 1920, pictureWidth: 2400 },
  post: { key: 'post', name: 'Post', ratio: '4:5', W: 900, H: 1125, top: 0, tall: true, videoWidth: 1080, pictureWidth: 1080 },
  story: { key: 'story', name: 'Story, Reel', ratio: '9:16', W: 900, H: 1600, top: 205, tall: true, videoWidth: 1080, pictureWidth: 1080 },
}
export const heightOf = (format: Format, width: number) => Math.round((width * format.H) / format.W)

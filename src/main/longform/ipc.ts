import { dialog, type BrowserWindow, type ipcMain } from 'electron'
import { checkProvider } from '../assistant/providers'
import {
  agyAccountAction, cancelAgySignIn, checkAgy, lastAgyStatus, logOutAgy, onAgyAccountAction, openAgySignInPage, signInAgy
} from './agy'
import { checkQwen } from './qwen'
import {
  loadLongformSettings, longformSettingsView, saveAccountLabel, setFreesoundKey, setLongformFolder, updateLongformSettings
} from './settings'
import { checkSkills, openSkillFolder, openTaskFile, skillInfo } from './skill'
import { openVideoFolder, styles } from './videos'
import {
  applyReview, applyRunLimits, approve, chapterDraft, continuePhase, createVideo, getVideo, keepChapterRender, keepSteps, listVideos, quickRender, recheckScript, renderChapter,
  runnerSnapshot, setChapterNote, setPhaseChoice, setRunMode, startPhase, stopPhase, stopQuickRender, tryPlanNow
} from './runner'
import {
  clearPointMark, closeReview, openReview, registerReviewPlayer, reloadReview, reviewState, seekReview, setPointMode, setReviewBounds
} from './review-preview'
import { addReviewImage, addReviewLink, deleteReviewNote, reviewNotesView, saveReviewNote, updateReviewNote } from './review-notes'
import {
  createStyle, restoreStyleVersion, sendStyleMessage, setStyleSkills, stopStyleMessage, styleChatView, styleSkills, styleVersionsView
} from './style-chat'
import { addBoardLink, addBoardPictureBytes, addBoardPictures, boardVideoState, removeBoardRef, starBoardRef, stopBoardVideo, styleBoard, sweepBoardVideoWork } from './style-refs'
import { applyStyleChoices, applyStylePreview, applyStyleToVideo, recoverStyleApplies } from './apply-style'
import { addVideoKitToStyle, fillStyleKit, styleKit } from './style-kit'
import { addStyleLook3d, makeStyleTest3d } from './style-3d'
import { setSamplePicture, styleVersionLook } from './style-extras'
import { cancelSkillImport, clearSkillImportStaging, installSkillImport, pickSkillZip, removeImportedSkill, setImportedSkillScripts } from './skill-import'
import { deletePreview, deleteVideo, sweepDeletingVideos } from './delete-video'
import { activityEntries } from './activity'
import { attachReport, checkQuotes, chooseAngle, openVideoFile, removeReport, researchView } from './research'
import { openLongformLink } from './open-link'
import { saveScript, scriptView } from './script'
import { narrationView } from './voice'
import { changeMusic, leaveMusic, musicBack, openVideoMusic, previewMusic, stopMusic, tidyVideoMusic } from './change-music'
import { deleteStyle, openStyleFolder, styleLibrary, sweepDeletingStyles } from './styles'
import { storyboardView } from './storyboard'
import { imagesView } from './images-view'
import { addFreesound, addMusic, addStarterMusic, listenFreesound, openSoundLibraryFolder, removeLibrarySound, searchFreesoundMusic, searchLibraryFreesound, soundLibraryView, updateMusic } from './sound-library'
import { videoSoundView } from './video-sound'
import { libraryEntries } from './library'
import { chapterRenderView, rescanChapter } from './chapter-render'
import { reviewView } from './review-view'
import { setYoutube, youtubeView } from './youtube-view'
import { setCaptions } from './captions'
import { deleteVoice, openVoicesFolder, renameVoice, voiceLibrary } from './voices'
import { saveStyleVoice, setStyleVoice, setVideoVoice } from './voice-use'
import {
  cutVoiceClip, designVoice, discardVoiceDraft, initVoiceLab, openVoiceFile, saveVoice, stopVoiceLab, testVoice, voiceLabState
} from './voice-lab'

/**
 * Long-form's IPC channels, all under `longform:`. `handle` is ipc-handlers' wrapper, so every
 * call is checked to come from BridgeClip's own window. Folders come from the native picker in
 * main, and the Freesound key goes in but never comes back out.
 */
export function registerLongformIpc(handle: typeof ipcMain.handle, getMainWindow: () => BrowserWindow | null): void {
  // Before the runner starts (Phase 9): an Apply style cut off by a crash is put back, and board
  // downloads a quit left behind are removed.
  recoverStyleApplies()
  void tidyVideoMusic()
  sweepBoardVideoWork()
  // Video deletes a locked file or a crash left part-way finish now, in the background (BUG-086).
  void sweepDeletingVideos()
  // And style deletes, the same way (BUG-098).
  void sweepDeletingStyles()
  onAgyAccountAction((state) => {
    const window = getMainWindow()
    if (window && !window.isDestroyed()) window.webContents.send('longform:agyAccountAction', state)
  })

  handle('longform:settings', () => longformSettingsView())
  handle('longform:updateSettings', (_event, update: unknown) => {
    const view = updateLongformSettings(update)
    applyRunLimits()
    return view
  })
  handle('longform:chooseFolder', async (_event, which: unknown) => {
    if (which !== 'storage' && which !== 'qwen') throw new Error('Unknown folder')
    const window = getMainWindow()
    if (!window) return null
    const result = await dialog.showOpenDialog(window, {
      properties: ['openDirectory', 'createDirectory'],
      title: which === 'storage' ? 'Choose the Long-form storage folder' : 'Choose the Qwen3-TTS folder (holding speak.py)'
    })
    if (result.canceled || result.filePaths.length === 0) return null
    return setLongformFolder(which, result.filePaths[0])
  })
  handle('longform:setFreesoundKey', (_event, value: unknown) => setFreesoundKey(value))
  handle('longform:clearFreesoundKey', () => setFreesoundKey(''))
  handle('longform:saveAccountLabel', (_event, email: unknown, label: unknown) => saveAccountLabel(email, label))

  handle('longform:skillInfo', () => skillInfo())
  handle('longform:checkSkills', () => checkSkills(loadLongformSettings()))
  handle('longform:openSkillFolder', () => openSkillFolder())
  handle('longform:openTaskFile', (_event, task: unknown) => openTaskFile(task))

  handle('longform:claudeStatus', () => checkProvider('claude'))
  handle('longform:qwenCheck', () => checkQwen(loadLongformSettings().qwen))

  // A full agy check runs once per session unless the page asks for a fresh one.
  handle('longform:agyStatus', (_event, refresh: unknown = false) => (refresh !== true && lastAgyStatus()) || checkAgy())
  handle('longform:agyAccountAction', () => agyAccountAction())
  handle('longform:agyLogOut', () => logOutAgy())
  handle('longform:agySignIn', () => signInAgy())
  handle('longform:agyCancelSignIn', () => cancelAgySignIn())
  handle('longform:agyOpenSignInPage', () => openAgySignInPage())

  // Videos, phases and the runner. Every id, phase, task and choice is checked in main.
  handle('longform:videos', () => listVideos())
  handle('longform:video', (_event, id: unknown) => getVideo(id))
  handle('longform:styles', () => styles())
  handle('longform:createVideo', (_event, request: unknown) => createVideo(request))
  handle('longform:startPhase', (_event, id: unknown, phaseId: unknown) => startPhase(id, phaseId))
  handle('longform:stopPhase', (_event, id: unknown, phaseId: unknown) => stopPhase(id, phaseId))
  handle('longform:continuePhase', (_event, id: unknown, phaseId: unknown) => continuePhase(id, phaseId))
  handle('longform:keepSteps', (_event, id: unknown, phaseIds: unknown) => keepSteps(id, phaseIds))
  handle('longform:tryPlanNow', (_event, id: unknown, phaseId: unknown) => tryPlanNow(id, phaseId))
  handle('longform:approve', (_event, id: unknown, approval: unknown, note: unknown) => approve(id, approval, note))
  handle('longform:setRunMode', (_event, id: unknown, mode: unknown) => setRunMode(id, mode))
  handle('longform:setPhaseChoice', (_event, id: unknown, phaseId: unknown, task: unknown, choice: unknown) => setPhaseChoice(id, phaseId, task, choice))
  handle('longform:deletePreview', (_event, id: unknown) => deletePreview(id))
  handle('longform:deleteVideo', (_event, id: unknown) => deleteVideo(id))
  handle('longform:openVideoFolder', (_event, id: unknown) => openVideoFolder(id))
  handle('longform:runner', () => runnerSnapshot())
  handle('longform:activity', () => activityEntries())

  // Research and script (Phase 3).
  handle('longform:research', (_event, id: unknown) => researchView(id))
  // Sources, sound credits, library sounds and Freesound pages, looked up by main (BUG-020).
  handle('longform:openLink', (_event, link: unknown) => openLongformLink(link))
  handle('longform:attachReport', (_event, id: unknown) => attachReport(id, getMainWindow()))
  handle('longform:removeReport', (_event, id: unknown, name: unknown) => removeReport(id, name))
  handle('longform:chooseAngle', (_event, id: unknown, index: unknown) => chooseAngle(id, index))
  handle('longform:checkQuotes', (_event, id: unknown) => checkQuotes(id))
  handle('longform:script', (_event, id: unknown) => scriptView(id))
  handle('longform:saveScript', (_event, id: unknown, edit: unknown) => saveScript(id, edit))
  handle('longform:recheckScript', (_event, id: unknown) => recheckScript(id))
  handle('longform:openVideoFile', (_event, id: unknown, relativePath: unknown) => openVideoFile(id, relativePath))

  // Narration (Phase 4).
  handle('longform:narration', (_event, id: unknown) => narrationView(id))

  // Styles, storyboard and images (Phase 5).
  handle('longform:styleLibrary', () => styleLibrary())
  handle('longform:deleteStyle', (_event, name: unknown) => deleteStyle(name))
  handle('longform:openStyleFolder', (_event, name: unknown) => openStyleFolder(name))
  handle('longform:storyboard', (_event, id: unknown) => storyboardView(id))
  handle('longform:images', (_event, id: unknown) => imagesView(id))

  // The sound library, music folder and a video's sound (Phase 6).
  handle('longform:soundLibrary', () => soundLibraryView())
  handle('longform:openSoundLibraryFolder', () => openSoundLibraryFolder())
  handle('longform:searchFreesound', (_event, query: unknown, minDuration: unknown, maxDuration: unknown) => searchLibraryFreesound(query, minDuration, maxDuration))
  handle('longform:addFreesound', (_event, id: unknown, kind: unknown, mood: unknown) => addFreesound(id, kind, mood))
  handle('longform:searchFreesoundMusic', (_event, search: unknown) => searchFreesoundMusic(search))
  handle('longform:listenFreesound', (_event, id: unknown) => listenFreesound(id))
  handle('longform:addStarterMusic', () => addStarterMusic())
  handle('longform:addMusic', () => addMusic(getMainWindow()))
  handle('longform:updateMusic', (_event, name: unknown, edit: unknown) => updateMusic(name, edit))
  handle('longform:removeLibrarySound', (_event, kind: unknown, id: unknown) => removeLibrarySound(kind, id))
  handle('longform:videoSound', (_event, id: unknown) => videoSoundView(id))
  handle('longform:videoMusic', (_event, id: unknown) => openVideoMusic(id))
  handle('longform:previewMusic', (_event, id: unknown, choice: unknown) => previewMusic(id, choice))
  handle('longform:changeMusic', (_event, id: unknown, choice: unknown, previewId: unknown) => changeMusic(id, choice, previewId))
  handle('longform:musicBack', (_event, id: unknown) => musicBack(id))
  handle('longform:stopMusic', (_event, id: unknown) => stopMusic(id))
  handle('longform:leaveMusic', (_event, id: unknown) => leaveMusic(id))

  // Chapters, review and the final video (Phase 7).
  handle('longform:chapterRender', (_event, id: unknown, chapter: unknown) => chapterRenderView(id, chapter))
  handle('longform:rescanChapter', (_event, id: unknown, chapter: unknown) => rescanChapter(id, chapter))
  handle('longform:keepChapterRender', (_event, id: unknown, chapter: unknown) => keepChapterRender(id, chapter))
  handle('longform:setChapterNote', (_event, id: unknown, chapter: unknown, text: unknown) => setChapterNote(id, chapter, text))

  // Director review (Next plan, Phase 2): the live player, pointing, notes, Apply changes and the app's own render.
  // The player view's drawing layer talks to review-preview on its own channel, from that view only.
  registerReviewPlayer()
  handle('longform:reviewOpen', (_event, id: unknown, chapter: unknown) => openReview(id, chapter))
  handle('longform:reviewClose', () => closeReview())
  handle('longform:reviewBounds', (_event, bounds: unknown) => setReviewBounds(bounds))
  handle('longform:reviewState', () => reviewState())
  handle('longform:reviewSeek', (_event, time: unknown) => seekReview(time))
  handle('longform:reviewReload', () => reloadReview())
  handle('longform:reviewPoint', (_event, shape: unknown) => setPointMode(shape))
  handle('longform:reviewClearMark', () => clearPointMark())
  handle('longform:reviewNotes', (_event, id: unknown, chapter: unknown) => reviewNotesView(id, chapter))
  handle('longform:saveReviewNote', (_event, id: unknown, chapter: unknown, note: unknown) => {
    const view = saveReviewNote(id, chapter, note)
    clearPointMark()
    return view
  })
  handle('longform:updateReviewNote', (_event, id: unknown, chapter: unknown, noteId: unknown, change: unknown) => updateReviewNote(id, chapter, noteId, change))
  handle('longform:deleteReviewNote', (_event, id: unknown, chapter: unknown, noteId: unknown) => deleteReviewNote(id, chapter, noteId))
  handle('longform:addReviewImage', (_event, id: unknown, chapter: unknown, noteId: unknown) => addReviewImage(getMainWindow(), id, chapter, noteId))
  handle('longform:addReviewLink', (_event, id: unknown, chapter: unknown, noteId: unknown, url: unknown) => addReviewLink(id, chapter, noteId, url))
  handle('longform:applyReview', (_event, id: unknown, chapter: unknown) => applyReview(id, chapter))
  handle('longform:renderChapter', (_event, id: unknown, chapter: unknown) => renderChapter(id, chapter))
  handle('longform:quickRender', (_event, id: unknown, chapter: unknown) => quickRender(id, chapter))
  handle('longform:stopQuickRender', (_event, id: unknown, chapter: unknown) => stopQuickRender(id, chapter))
  handle('longform:chapterDraft', (_event, id: unknown, chapter: unknown) => chapterDraft(id, chapter))

  // The Style workspace (Next plan, Phase 3): a chat per style, its versions, references and skills.
  handle('longform:createStyle', (_event, name: unknown, title: unknown) => createStyle(name, title))
  handle('longform:styleChat', (_event, name: unknown) => styleChatView(name))
  handle('longform:sendStyleMessage', (_event, name: unknown, message: unknown) => sendStyleMessage(name, message))
  handle('longform:stopStyleMessage', (_event, name: unknown) => stopStyleMessage(name))
  handle('longform:styleSkills', (_event, name: unknown) => styleSkills(name))
  handle('longform:setStyleSkills', (_event, name: unknown, skills: unknown) => setStyleSkills(name, skills))
  handle('longform:styleVersions', (_event, name: unknown) => styleVersionsView(name))
  handle('longform:restoreStyleVersion', (_event, name: unknown, version: unknown) => restoreStyleVersion(name, version))
  handle('longform:styleBoard', (_event, name: unknown) => styleBoard(name))
  handle('longform:addBoardPictures', (_event, name: unknown) => addBoardPictures(getMainWindow(), name))
  handle('longform:addBoardPictureBytes', (_event, name: unknown, bytes: unknown) => addBoardPictureBytes(name, bytes))
  handle('longform:addBoardLink', (_event, name: unknown, url: unknown) => addBoardLink(name, url))
  handle('longform:stopBoardVideo', (_event, name: unknown) => stopBoardVideo(name))
  handle('longform:boardVideoState', (_event, name: unknown) => boardVideoState(name))
  handle('longform:applyStyleChoices', (_event, name: unknown) => applyStyleChoices(name))
  handle('longform:applyStylePreview', (_event, name: unknown, videoId: unknown) => applyStylePreview(name, videoId))
  handle('longform:applyStyleToVideo', (_event, name: unknown, videoId: unknown) => applyStyleToVideo(name, videoId))
  handle('longform:starBoardRef', (_event, name: unknown, id: unknown, starred: unknown) => starBoardRef(name, id, starred))
  handle('longform:removeBoardRef', (_event, name: unknown, id: unknown) => removeBoardRef(name, id))
  handle('longform:styleKit', (_event, name: unknown) => styleKit(name))
  handle('longform:fillStyleKit', (_event, name: unknown, videoId: unknown, replace: unknown) => fillStyleKit(name, videoId, replace))
  handle('longform:addVideoKit', (_event, name: unknown, videoId: unknown, allowDrop: unknown) => addVideoKitToStyle(name, videoId, allowDrop))
  handle('longform:addStyleLook3d', (_event, name: unknown) => addStyleLook3d(name))
  handle('longform:makeStyleTest3d', (_event, name: unknown) => makeStyleTest3d(name))
  handle('longform:setSamplePicture', (_event, name: unknown) => setSamplePicture(getMainWindow(), name))
  handle('longform:styleVersionLook', (_event, name: unknown, version: unknown) => styleVersionLook(name, version))
  // A skill zip left waiting for review when BridgeClip last closed.
  clearSkillImportStaging()
  handle('longform:pickSkillZip', () => pickSkillZip(getMainWindow()))
  handle('longform:installSkillImport', (_event, stagingId: unknown, replace: unknown) => installSkillImport(stagingId, replace))
  handle('longform:cancelSkillImport', (_event, stagingId: unknown) => cancelSkillImport(stagingId))
  handle('longform:removeImportedSkill', (_event, name: unknown) => removeImportedSkill(name))
  handle('longform:setImportedSkillScripts', (_event, name: unknown, allow: unknown) => setImportedSkillScripts(name, allow))
  handle('longform:review', (_event, id: unknown) => reviewView(id))

  // The Library and YouTube files (Phase 8).
  handle('longform:library', () => libraryEntries())
  handle('longform:youtube', (_event, id: unknown) => youtubeView(id))
  handle('longform:setYoutube', (_event, id: unknown, enabled: unknown) => setYoutube(id, enabled))
  handle('longform:setCaptions', (_event, id: unknown, burn: unknown) => setCaptions(id, burn))

  // Saved voices and the voice lab (Phase 9). The lab's file picker opens in main.
  initVoiceLab()
  handle('longform:voices', () => voiceLibrary())
  handle('longform:renameVoice', (_event, name: unknown, title: unknown) => renameVoice(name, title))
  handle('longform:deleteVoice', (_event, name: unknown) => deleteVoice(name))
  handle('longform:openVoicesFolder', () => openVoicesFolder())
  handle('longform:setStyleVoice', (_event, style: unknown, voice: unknown) => setStyleVoice(style, voice))
  handle('longform:saveStyleVoice', (_event, style: unknown, title: unknown) => saveStyleVoice(style, title))
  handle('longform:setVideoVoice', (_event, id: unknown, voice: unknown) => setVideoVoice(id, voice))
  handle('longform:voiceLab', () => voiceLabState())
  handle('longform:designVoice', (_event, request: unknown) => designVoice(request))
  handle('longform:openVoiceFile', () => openVoiceFile())
  handle('longform:cutVoiceClip', (_event, request: unknown) => cutVoiceClip(request))
  handle('longform:testVoice', (_event, request: unknown) => testVoice(request))
  handle('longform:saveVoice', (_event, request: unknown) => saveVoice(request))
  handle('longform:discardVoiceDraft', () => discardVoiceDraft())
  handle('longform:stopVoiceLab', () => stopVoiceLab())
}

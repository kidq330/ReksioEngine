import { DisplayType, ParentType, XRayInfo } from './index'
import { AnimoDefinition } from '../../fileFormats/cnv/types'
import { Engine } from '../index'
import { assert, InvalidObjectError } from '../../common/errors'
import * as PIXI from 'pixi.js'
import { Graphics, Rectangle, Sprite, Texture } from 'pixi.js'
import { ANN, Event } from '../../fileFormats/ann'
import { ButtonLogicComponent, Event as FSMEvent, State } from '../components/button'
import { loadSound } from '../../filesystem/assetsLoader'
import { FileNotFoundError } from '../../filesystem/fileLoader'
import { AdvancedSprite, createHitmapFromImageBytes, mergeAlpha } from '../rendering'
import { method, int } from '../../common/types'
import { CollisionsComponent } from '../components/collisions'
import { Sound } from '../audio'
import { logger } from '../logging'

export class Animo extends DisplayType<AnimoDefinition> {
    private buttonLogic: ButtonLogicComponent
    readonly collisions: CollisionsComponent

    public isPlaying: boolean = false
    private currentFrame: number = 0
    private currentEvent: Event | null = null

    private eventEndedLastTick: Event | null = null
    private buttonInteractArea: Graphics | null = null

    private fps: number = 16
    private backward = false
    private timeSinceLastFrame: number = 0

    private positionX: number = 0
    private positionOffsetX: number = 0
    private positionY: number = 0
    private positionOffsetY: number = 0

    public anchorOffsetX: number = 0
    public anchorOffsetY: number = 0

    private annFile: ANN | null = null
    private sprite: AdvancedSprite | null = null
    // Visibility set by scripts while no animation is loaded yet
    private visibleWithoutSprite: boolean | null = null

    private textures = new Map<number, PIXI.Texture>()
    private originalPixels = new Map<PIXI.BaseTexture, Uint8Array>()
    private hitmaps = new Map<number, Uint8Array>()
    private sounds = new Map<string, Sound>()

    public static Events = {
        ONFINISHED: 'ONFINISHED',
        ONSTARTED: 'ONSTARTED',
    }

    constructor(engine: Engine, parent: ParentType<any> | null, definition: AnimoDefinition) {
        super(engine, parent, definition)
        this.fps = definition.FPS ?? 16
        this.collisions = new CollisionsComponent(engine, this)
        this.buttonLogic = new ButtonLogicComponent(this.onButtonStateChange.bind(this))
    }

    async init() {
        try {
            this.annFile = await this.loadAnimation(this.definition.FILENAME)
        } catch (err) {
            if (!(err instanceof InvalidObjectError)) {
                throw err
            }
            // Keep the object, scripts may LOAD a real animation into it later
            // (e.g. Czarodzieje LABIRYNT declares FILENAME=BLANK.ANN which doesn't exist)
            logger.warn(`ANN file '${this.definition.FILENAME}' not found, ANIMO left empty`, { animo: this })
        }
    }

    async applyDefaults() {
        const existingObjectWithFilename: Animo | null = this.engine.scopeManager.find(
            (key: string, object) =>
                object !== this &&
                object instanceof Animo &&
                object.definition.FILENAME === this.definition.FILENAME &&
                object.sprite != null
        )
        if (existingObjectWithFilename != null) {
            this.sprite = existingObjectWithFilename.sprite
        } else if (this.annFile !== null) {
            await this.initSprite()
        }
    }

    async ready() {
        await this.callbacks.run('ONINIT')
    }

    destroy() {
        if (this.sprite !== null) {
            this.engine.rendering.removeFromStage(this.sprite)
        }
        if (this.buttonInteractArea !== null) {
            this.buttonLogic.unregisterInteractive(this.buttonInteractArea)
            this.engine.rendering.removeFromStage(this.buttonInteractArea)
        }
        for (const sound of this.sounds.values()) {
            sound.stop()
        }
        this.sounds.clear()
    }

    async tick(elapsedMS: number) {
        await this.buttonLogic.tick()
        this.collisions.tick()

        if (!this.isPlaying) {
            return
        }

        this.timeSinceLastFrame += elapsedMS * this.engine.speed

        const frameLength = (1 / this.fps) * 1000
        while (this.isPlaying && this.timeSinceLastFrame >= frameLength) {
            await this.tickAnimation()
            this.timeSinceLastFrame -= frameLength
        }
    }

    public getDefaultEvent() {
        assert(this.annFile !== null)
        // Find first event with any frames
        const defaultEvent = this.annFile.events.find((event) => event.framesCount > 0)
        if (defaultEvent !== undefined) {
            return defaultEvent.name
        }
        return null
    }

    private async loadAnimation(path: string) {
        try {
            const relativePath = await this.resolveFilePath(path)

            const annFile = await this.engine.filesystem.getANNFile(relativePath)
            await this.loadSfx(annFile)

            logger.debug(`ANN file '${path}' loaded successfully!`, {
                animo: this,
                annFile,
            })
            return annFile
        } catch (err) {
            if (err instanceof FileNotFoundError) {
                throw new InvalidObjectError('ANN file not found')
            }
            throw err
        }
    }

    private async loadSfx(annFile: ANN) {
        const loadSoundIfNotExists = async (filename: string) => {
            const normalizedSFXFilename = filename.toLowerCase().replace('sfx\\', '')
            const resolvedPath = await this.engine.resolvePath(normalizedSFXFilename, 'wavs/sfx')
            try {
                const sound = await loadSound(this.engine.filesystem, resolvedPath)
                this.sounds.set(filename, sound)
            } catch (err) {
                logger.warn(
                    'Failed to load sfx sound',
                    {
                        animo: this,
                        filename,
                        resolvedPath,
                    },
                    err
                )
            }
        }

        const soundsNames = new Set<string>()
        for (const event of annFile.events) {
            for (const frame of event.frames) {
                frame.sounds.forEach((name) => soundsNames.add(name))
            }
        }

        await Promise.all([...soundsNames].map(loadSoundIfNotExists))
    }

    private async initSprite() {
        assert(this.annFile !== null)

        this.sprite = new AdvancedSprite()
        this.sprite.name = `${this.name} [ANIMO]` // For PIXI Devtools
        this.sprite.eventMode = 'none'
        this.sprite.visible = this.visibleWithoutSprite ?? this.definition.VISIBLE
        this.visibleWithoutSprite = null
        this.setPriority(this.priorityWithoutSprite ?? this.definition.PRIORITY ?? 0)
        this.priorityWithoutSprite = null
        if (this.opacityWithoutSprite !== null) {
            this.sprite.alpha = this.opacityWithoutSprite / 255
            this.opacityWithoutSprite = null
        }

        if (this.definition.TOCANVAS) {
            this.engine.rendering.addToStage(this.sprite, this)
        }

        this.currentEvent = this.getEvent(this.getDefaultEvent() ?? '')
        if (this.currentEvent) {
            await this.changeFrame(this.currentEvent, 0, false)
        }
    }

    // SETPRIORITY before the ANIMO has a sprite (empty FILENAME) applies on LOAD
    private priorityWithoutSprite: number | null = null

    setPriority(priority: number) {
        if (this.sprite === null) {
            this.priority = priority
            this.priorityWithoutSprite = priority
            return
        }
        super.setPriority(priority)
    }

    private getTexture(imageIndex: number): Texture {
        assert(this.annFile != null)

        // Check if cached already
        if (this.textures.has(imageIndex)) {
            return this.textures.get(imageIndex)!
        }

        const baseTexture = PIXI.BaseTexture.fromBuffer(
            new Uint8Array(this.annFile.images[imageIndex]),
            this.annFile.annImages[imageIndex].width,
            this.annFile.annImages[imageIndex].height
        )

        const texture = new PIXI.Texture(baseTexture)
        this.textures.set(imageIndex, texture)
        return texture
    }

    private getHitmap(imageIndex: number): Uint8Array {
        assert(this.annFile != null)

        if (this.hitmaps.has(imageIndex)) {
            return this.hitmaps.get(imageIndex)!
        }

        const hitmap = createHitmapFromImageBytes(this.annFile.images[imageIndex])
        this.hitmaps.set(imageIndex, hitmap)
        return hitmap
    }

    private async tickAnimation() {
        assert(this.annFile !== null && this.sprite !== null)

        const event = this.currentEvent
        if (!event) {
            return
        }

        if (this.eventEndedLastTick === this.currentEvent) {
            this.eventEndedLastTick = null
            await this.stop(true)
            return
        }

        await this.changeFrame(event, this.currentFrame)

        if (this.currentFrame === 0) {
            await this.ONSTARTED()
        }

        // Animation might get stopped in ONFRAMECHANGED callback like in UFO:S65_ZAMEK
        // If we wouldn't return there then if ONFINISHED has PLAY then it will never stop running
        // because PLAY is changing isPlaying back to true
        if (!this.isPlaying) {
            return
        }

        // Event might be changed in ONFRAMECHANGED or ONSTARTED
        // event.name might be lowercase
        if (event !== this.currentEvent) {
            return
        }

        // Random sound out of them?
        const eventFrame = event.frames[this.currentFrame]
        if (eventFrame.sounds.length > 0) {
            const filenames = eventFrame.sounds
            const randomFilename = filenames[Math.floor(this.engine.clock.random() * filenames.length)]

            if (this.sounds.has(randomFilename)) {
                logger.debug(`Playing sound '${randomFilename}'`, {
                    animo: this,
                })
                const sound = this.sounds.get(randomFilename)!
                sound.play()
            }
        }

        if (this.backward) {
            if (this.currentFrame <= 0) {
                this.eventEndedLastTick = this.currentEvent
            } else {
                this.currentFrame--
            }
        } else if (event.loopFramesEndIndex !== 0 && this.currentFrame === event.loopFramesEndIndex) {
            // TODO: handle event.loopRepeatsCount
            this.currentFrame = event.loopFramesStartIndex
        } else if (this.currentFrame + 1 >= event.framesCount) {
            this.currentFrame = 0
            this.eventEndedLastTick = this.currentEvent
        } else {
            this.currentFrame++
        }
    }

    // Offset of the current frame's image from the object's position
    getFrameOffset() {
        return {
            x: this.positionOffsetX - this.anchorOffsetX,
            y: this.positionOffsetY - this.anchorOffsetY,
        }
    }

    public syncPosition() {
        assert(this.sprite !== null)
        this.sprite.x =
            this.positionX + this.positionOffsetX - this.anchorOffsetX + this.sprite.width * this.sprite.anchor.x
        this.sprite.y =
            this.positionY + this.positionOffsetY - this.anchorOffsetY + this.sprite.height * this.sprite.anchor.y
    }

    private async changeFrame(event: Event, frameIdx: number, signal = true) {
        assert(this.annFile !== null)
        assert(this.sprite !== null)
        assert(event !== null)

        const eventFrame = event.frames[frameIdx]
        if (eventFrame === undefined) {
            logger.warn(`Attempted to change to non-existent frame ${frameIdx}`, {
                animo: this,
            })
            return
        }

        const imageIndex = event.framesImageMapping[frameIdx]
        const annImage = this.annFile.annImages[imageIndex]

        this.sprite.texture = this.getTexture(imageIndex)
        this.sprite.hitmap = this.getHitmap(imageIndex)
        this.sprite.name = `${this.name} (${event.name}) (ANIMO)` // For PIXI Devtools

        this.positionOffsetX = annImage.positionX + eventFrame.positionX
        this.positionOffsetY = annImage.positionY + eventFrame.positionY
        this.syncPosition()

        this.sprite.width = annImage.width
        this.sprite.height = annImage.height

        if (this.buttonInteractArea !== null) {
            this.buttonInteractArea.hitArea = this.sprite.getBounds()
        }

        if (signal) {
            await this.callbacks.run('ONFRAMECHANGED', event.name)
        }
    }

    private changeImage(imageIndex: number) {
        assert(this.annFile !== null)
        assert(this.sprite !== null)

        const annImage = this.annFile.annImages[imageIndex]
        if (annImage === undefined) {
            logger.warn(`Attempted to change to non-existent frame image ${imageIndex}`, {
                animo: this,
            })
            return
        }

        this.sprite.texture = this.getTexture(imageIndex)
        this.sprite.hitmap = this.getHitmap(imageIndex)

        this.positionOffsetX = annImage.positionX
        this.positionOffsetY = annImage.positionY
        this.syncPosition()

        this.sprite.width = annImage.width
        this.sprite.height = annImage.height

        if (this.buttonInteractArea !== null) {
            this.buttonInteractArea.hitArea = this.sprite.getBounds()
        }
    }

    // A second argument is ignored, as in the original (Czarodzieje and Kapitan Nemo pass 0)
    @method()
    async PLAY(name?: string, ...ignored: any[]) {
        if (name === undefined) {
            this.SHOW()
            this.RESUME()
            return
        }

        await this.playEvent(name)
    }

    // Plays an event by its index. An index outside the events does nothing, like PLAY of an unknown event.
    @method()
    async NPLAY(index: int) {
        const event = this.annFile?.events[index]
        if (event !== undefined) {
            await this.playEvent(event.name)
        }
    }

    async playEvent(name: string) {
        if (!this.hasEvent(name.toString())) {
            return
        }

        const event = this.getEvent(name)
        assert(event !== null)
        if (event.framesCount === 0) {
            await this.ONFINISHED()
            return
        }

        this.eventEndedLastTick = null
        this.isPlaying = true

        assert(this.sprite !== null)
        this.sprite.visible = true

        this.currentFrame = 0
        this.currentEvent = this.getEvent(name)

        // Animation could be paused before next tick, and it wouldn't render new frame
        // Tick animation so that it's not signaling twice for 0 frame
        // + it has to call ONSTARTED instantly
        await this.tickAnimation()
    }

    private async forceRender() {
        assert(this.currentEvent !== null)
        await this.changeFrame(this.currentEvent, this.currentFrame, true)
    }

    private async ONFINISHED() {
        assert(this.currentEvent !== null)
        const index = this.currentEvent.name.toUpperCase()
        await this.callbacks.run('ONFINISHED', index)
        await this.events?.trigger('ONFINISHED', index)
    }

    private async ONSTARTED() {
        assert(this.currentEvent !== null)
        const index = this.currentEvent.name.toUpperCase()
        await this.callbacks.run('ONSTARTED', index)
        await this.events?.trigger('ONSTARTED', index)
    }

    // For some reason there is sometimes a string passed
    @method()
    async STOP(shouldSignal?: boolean | string) {
        await this.stop(shouldSignal !== false && shouldSignal !== 'FALSE')
    }

    async stop(shouldSignal: boolean) {
        this.isPlaying = false
        this.currentFrame = 0
        if (shouldSignal) {
            await this.ONFINISHED()
        }
    }

    @method()
    PAUSE() {
        this.isPlaying = false
    }

    @method()
    RESUME() {
        this.isPlaying = true
    }

    @method()
    async NEXTFRAME() {
        await this.stepFrame(1)
    }

    @method()
    async PREVFRAME() {
        await this.stepFrame(-1)
    }

    // Shows the next or previous frame of the current event, wrapping around
    private async stepFrame(step: number) {
        if (this.currentEvent === null || this.currentEvent.framesCount === 0) {
            return
        }
        const count = this.currentEvent.framesCount
        this.currentFrame = (((this.currentFrame + step) % count) + count) % count
        await this.changeFrame(this.currentEvent, this.currentFrame)
    }

    @method()
    SETBACKWARD() {
        this.backward = true
    }

    @method()
    SETFORWARD() {
        this.backward = false
    }

    // Cuts another object's alpha into the current frame, starting from the frame's original pixels, so
    // only the latest position of the mask is visible. (x, y) are relative to the ANIMO's position.
    // Wehikuł Czasu's CIEMNAJASKINIA moves a light around Reksio through a dark overlay this way.
    @method()
    MERGEALPHA(x: int, y: int, name: string) {
        assert(this.sprite !== null)
        const baseTexture = this.sprite.texture.baseTexture
        const pixels = (baseTexture.resource as PIXI.BufferResource).data as Uint8Array
        let originalPixels = this.originalPixels.get(baseTexture)
        if (originalPixels === undefined) {
            originalPixels = pixels.slice()
            this.originalPixels.set(baseTexture, originalPixels)
        }
        pixels.set(originalPixels)

        const other = this.getObject<DisplayType<any>>(name)?.getRenderObject() ?? null
        if (other !== null && other.hitmap !== undefined) {
            const offset = this.getFrameOffset()
            mergeAlpha(
                pixels,
                baseTexture.width,
                baseTexture.height,
                x - offset.x,
                y - offset.y,
                other.hitmap,
                other.texture.width,
                other.texture.height
            )
        }
        baseTexture.update()
    }

    // SETANCHOR(x, y) sets the anchor point in pixels relative to the animation's origin,
    // e.g. ANNREX^SETANCHOR(0,-100) in Wehikuł Czasu's ARCADE. The coordinate system is a guess.
    @method()
    SETANCHOR(anchor: string | int, y?: int) {
        assert(this.sprite !== null)

        if (y !== undefined) {
            this.anchorOffsetX = Number(anchor)
            this.anchorOffsetY = y
            return
        }

        switch (anchor) {
            case 'CENTER':
                this.anchorOffsetX = this.positionOffsetX + Math.round(this.sprite.width / 2)
                this.anchorOffsetY = this.positionOffsetY + Math.round(this.sprite.height / 2)
                break
            case 'LEFTUPPER':
                this.anchorOffsetX = this.positionOffsetX
                this.anchorOffsetY = this.positionOffsetY
                break
            case 'LEFTLOWER':
                this.anchorOffsetX = this.positionOffsetX
                this.anchorOffsetY = this.positionOffsetY + this.sprite.height
                break
            case 'RIGHTUPPER':
                this.anchorOffsetX = this.positionOffsetX + this.sprite.width
                this.anchorOffsetY = this.positionOffsetY
                break
            case 'RIGHTLOWER':
                this.anchorOffsetX = this.positionOffsetX + this.sprite.width
                this.anchorOffsetY = this.positionOffsetY + this.sprite.height
                break
            default:
                logger.warn('Invalid anchor specifier - resetting anchor values.', {
                    animo: this,
                })
                this.anchorOffsetX = 0
                this.anchorOffsetY = 0
                break
        }
    }

    @method()
    async SETFRAME(eventNameOrFrameIdx: string | int, frameIdx?: int) {
        if (frameIdx === undefined) {
            const imageIndex = Number(eventNameOrFrameIdx)
            assert(!Number.isNaN(imageIndex))
            this.changeImage(imageIndex)
            return
        }

        const event = this.findEventForSetFrame(eventNameOrFrameIdx)
        if (event === null) {
            return
        }
        const newEventFrame = frameIdx === -1 ? 0 : frameIdx

        // Necessary in S63_OBOZ
        if (newEventFrame < event.framesCount) {
            this.currentEvent = event
            this.currentFrame = newEventFrame

            // Force render because some animations might not be playing,
            // but they display something (like a keypad screen in S73_0_KOD in UFO)
            await this.forceRender()
        }
    }

    // Mirrors CMC_Animo_Runner::setFrame in PIKLIB8 and BlooMoo: an INTEGER is the event's index (-1 the
    // current event), and a name is looked up with CAnimo::getFrameNo, which gives the first event when no
    // event has that name. Kapitan Nemo's fuel counter relies on it: SETFRAME("LICZBY",n) on LICZBY.ANN, whose
    // only event is "licz".
    private findEventForSetFrame(eventNameOrIdx: string | number): Event | null {
        if (this.annFile === null) {
            return null
        }
        if (typeof eventNameOrIdx === 'number') {
            return eventNameOrIdx === -1 ? this.currentEvent : (this.annFile.events[eventNameOrIdx] ?? null)
        }
        return this.getEvent(eventNameOrIdx) ?? this.annFile.events[0] ?? null
    }

    @method()
    SETFPS(fps: int) {
        this.fps = fps
    }

    // Arguments are ignored, as in the original: Kapitan Nemo's TUNEL calls ANNBABELKIW_1^SHOW("BABELKI")
    @method()
    SHOW(...ignored: any[]) {
        this.setVisible(true)
    }

    @method()
    HIDE() {
        this.setVisible(false)
    }

    private setVisible(visible: boolean) {
        if (this.sprite === null) {
            this.visibleWithoutSprite = visible
        } else {
            this.sprite.visible = visible
        }
    }

    @method()
    ISVISIBLE(): boolean {
        return this.sprite?.visible ?? this.visibleWithoutSprite ?? this.definition.VISIBLE
    }

    @method()
    async MOVE(xOffset: int, yOffset: int) {
        await this.move(xOffset, yOffset)
    }

    async move(xOffset: number, yOffset: number) {
        await this.SETPOSITION(this.positionX + xOffset, this.positionY + yOffset)
    }

    // Without a sprite yet (empty FILENAME, e.g. Kapitan Nemo's walker class) the position waits for a LOAD
    @method()
    async SETPOSITION(x: int, y: int) {
        this.positionX = x
        this.positionY = y
        if (this.sprite === null) {
            return
        }
        this.syncPosition()
        await this.onMove()
    }

    @method()
    async SETASBUTTON(enabled: boolean, showPointer: boolean) {
        assert(this.sprite !== null)
        if (enabled) {
            if (this.buttonInteractArea === null) {
                this.buttonInteractArea = new Graphics()
                this.engine.rendering.addToStage(this.buttonInteractArea, this)
                this.buttonLogic.registerInteractive(this.buttonInteractArea, showPointer)
            }

            this.buttonInteractArea.name = `${this.name} (ANIMO Button)` // For PIXI Devtools
            this.buttonInteractArea.hitArea = this.sprite.getBounds()
            this.buttonInteractArea.zIndex = this.sprite.zIndex

            await this.buttonLogic.enable()
            await this.playEvent('ONNOEVENT')
        } else {
            if (this.buttonInteractArea) {
                this.buttonLogic.unregisterInteractive(this.buttonInteractArea)
                this.engine.rendering.removeFromStage(this.buttonInteractArea)
                this.buttonInteractArea = null
            }
            await this.buttonLogic?.disable()
        }
    }

    @method()
    async DISABLE() {
        await this.buttonLogic.disable() // not sure
    }

    private async onButtonStateChange(prevState: State, event: FSMEvent, newState: State) {
        const playEventIfExists = async (eventName: string) => {
            if (this.hasEvent(eventName)) {
                await this.playEvent(eventName)
            } else if (this.hasEvent('PLAY')) {
                await this.playEvent('PLAY')
            }
        }

        switch (newState) {
            case State.HOVERED:
                await playEventIfExists('ONFOCUSON')
                await this.callbacks.run(event === FSMEvent.UP ? 'ONRELEASE' : 'ONFOCUSON')
                break
            case State.STANDARD:
                if (event === FSMEvent.ENABLE) {
                    await playEventIfExists('ONNOEVENT')
                } else {
                    await playEventIfExists('ONFOCUSOFF')
                    await this.callbacks.run('ONFOCUSOFF')
                }
                break
            case State.PRESSED:
                await playEventIfExists('ONCLICK')
                await this.callbacks.run('ONCLICKED')
                await this.callbacks.run('ONCLICK')
                break
        }
    }

    @method()
    GETCENTERX(): int {
        assert(this.sprite !== null)
        return Math.round(this.sprite.getGlobalPosition().x + this.sprite.width / 2)
    }

    @method()
    GETCENTERY(): int {
        assert(this.sprite !== null)
        return Math.round(this.sprite.getGlobalPosition().y + this.sprite.height / 2)
    }

    // CMC_Animo_Runner::getPositionX (PIKLIB8 and BlooMoo alike) returns where the current frame is drawn
    // (CAnimo::GetPosition: position + image and event frame offsets) without arguments, and the position set
    // with SETPOSITION (CAnimo::getPosition) with any argument; its value isn't read. Kapitan Nemo uses both:
    // GETPOSITIONX(FALSE)-GETPOSITIONX() is a frame's offset, and ANLOCO_1^SETPOSITION(ANLOCO^GETPOSITIONX(TRUE),…)
    // copies a position to a clone.
    @method()
    GETPOSITIONX(objectPosition?: boolean): int {
        return objectPosition !== undefined ? this.positionX : this.framePosition().x
    }

    @method()
    GETPOSITIONY(objectPosition?: boolean): int {
        return objectPosition !== undefined ? this.positionY : this.framePosition().y
    }

    private framePosition() {
        assert(this.sprite !== null)
        return this.sprite.getGlobalPosition()
    }

    // The right and bottom edges of the current frame, e.g. the feet of a walking character (Kapitan Nemo)
    @method()
    GETENDX(): int {
        return this.framePosition().x + this.GETWIDTH()
    }

    @method()
    GETENDY(): int {
        return this.framePosition().y + this.GETHEIGHT()
    }

    @method()
    GETFRAMENAME(frameID?: string | int, iFrameNo?: int): string | null {
        assert(this.currentEvent !== null)

        if (frameID === undefined && iFrameNo === undefined) {
            return this.currentEvent.frames[this.currentFrame].name
        }

        assert(frameID !== undefined && iFrameNo !== undefined)
        assert(this.annFile !== null)

        const event = typeof frameID === 'string' ? this.getEvent(frameID) : this.annFile.events[frameID]
        assert(event !== null)
        const name = event?.frames[iFrameNo].name
        return name === undefined ? null : name
    }

    @method()
    GETMAXWIDTH(): int {
        assert(this.annFile !== null)
        return Math.max(...this.annFile.annImages.map((e) => e.width))
    }

    @method()
    GETWIDTH(): int {
        return this.currentFrameImage()?.width ?? 0
    }

    @method()
    GETHEIGHT(): int {
        return this.currentFrameImage()?.height ?? 0
    }

    private currentFrameImage() {
        if (this.annFile === null || this.currentEvent === null) {
            return null
        }
        return this.annFile.annImages[this.currentEvent.framesImageMapping[this.currentFrame]] ?? null
    }

    @method()
    GETNOFINEVENT(name: string): int {
        return this.getEvent(name)?.framesCount ?? 0
    }

    currentEventName(): string {
        assert(this.currentEvent !== null)
        return this.currentEvent.name.toUpperCase()
    }

    @method()
    GETEVENTNAME(eventIndex?: int): string {
        if (eventIndex === undefined) {
            return this.currentEventName()
        } else {
            const event = this.getAllEvents()[eventIndex]
            assert(event !== undefined)
            return event.name.toUpperCase()
        }
    }

    @method()
    GETFRAME(): int {
        assert(this.currentEvent !== null)
        return this.currentEvent.framesImageMapping[this.currentFrame]
    }

    @method()
    GETCFRAMEINEVENT(): int {
        return this.currentFrame
    }

    @method()
    GETNOF(): int {
        return this.annFile?.header.framesCount ?? 0
    }

    @method()
    GETNOE(): int {
        return this.annFile?.events.length ?? 0
    }

    @method()
    GETCURRFRAMEPOSX(): int {
        assert(this.currentEvent !== null)
        return this.currentEvent.frames[this.currentFrame].positionX
    }

    @method()
    GETCURRFRAMEPOSY(): int {
        assert(this.currentEvent !== null)
        return this.currentEvent.frames[this.currentFrame].positionY
    }

    @method()
    ISPLAYING(animName?: string): boolean {
        assert(this.currentEvent !== null)
        return this.isPlaying && (animName === undefined || this.currentEvent.name.toUpperCase() === animName)
    }

    // TODO: alternative 5 arg version
    // Whether the point lies on the current frame: within its rectangle and, with checkAlpha, on a pixel that
    // isn't transparent (CAnimo6::isAt in PIKLIB8 asks the frame's image). Czarodzieje's LABIRYNT steers its
    // enemies with *VARPATHNAME^ISAT(x,y,TRUE) on an invisible map, so the sprite's own position is used rather
    // than its world transform, which PIXI only updates for visible objects.
    @method()
    ISAT(x: int, y: int, checkAlpha: boolean = false): boolean {
        const sprite = this.sprite
        if (sprite === null) {
            return false
        }
        const width = sprite.texture.orig.width
        const height = sprite.texture.orig.height
        const localX = Math.trunc(x - sprite.x + width * sprite.anchor.x)
        const localY = Math.trunc(y - sprite.y + height * sprite.anchor.y)
        if (localX < 0 || localY < 0 || localX >= width || localY >= height) {
            return false
        }
        return !checkAlpha || (sprite.hitmap?.[localY * width + localX] ?? 0) > 0
    }

    @method()
    ISNEAR(objectName: string, percentage: int): boolean {
        const otherObject = this.getObject(objectName)
        if (otherObject === null || !(otherObject instanceof DisplayType)) {
            return false
        }

        const otherSprite: Sprite | null = otherObject.getRenderObject()
        assert(otherSprite !== null)

        const thisSprite: Sprite | null = this.getRenderObject()
        assert(thisSprite !== null)

        const boundsThis = thisSprite.getBounds()
        const boundsOther = otherSprite.getBounds()

        const x1 = Math.max(boundsThis.x, boundsOther.x)
        const y1 = Math.max(boundsThis.y, boundsOther.y)
        const x2 = Math.min(boundsThis.x + boundsThis.width, boundsOther.x + boundsOther.width)
        const y2 = Math.min(boundsThis.y + boundsThis.height, boundsOther.y + boundsOther.height)

        const intersectionWidth = Math.max(0, x2 - x1)
        const intersectionHeight = Math.max(0, y2 - y1)
        const intersectionArea = intersectionWidth * intersectionHeight

        const areaThis = boundsThis.width * boundsThis.height
        const val = intersectionArea / areaThis
        return val * 100 > percentage
    }

    @method()
    MONITORCOLLISION(newState: boolean) {
        this.collisions.enabled = true
    }

    @method()
    REMOVEMONITORCOLLISION() {
        this.collisions.enabled = false
    }

    @method()
    SETOPACITY(opacity: int) {
        if (this.sprite === null) {
            this.opacityWithoutSprite = opacity
            return
        }
        this.sprite.alpha = opacity / 255
    }

    // SETOPACITY before the ANIMO has a sprite applies on LOAD, like SETPRIORITY: Czarodzieje's ARRAS sets the
    // opacity of ANNMAGIA's clones before loading their animation
    private opacityWithoutSprite: number | null = null

    @method()
    async LOAD(path: string) {
        this.destroy()
        this.annFile = await this.loadAnimation(path)
        // The frame caches belong to the previous animation. New maps rather than clear(): clones share them.
        this.textures = new Map()
        this.hitmaps = new Map()
        this.originalPixels = new Map()
        await this.initSprite()
    }

    // Only triggered on explicit position change
    // Animation offset change doesn't trigger it
    private async onMove() {
        await this.collisions.handle(async (object: Animo) => {
            await this.callbacks.run('ONCOLLISION', object.name)
        })
    }

    // An ANIMO without a file has no events, so PLAY does nothing until a LOAD
    public getEvent(name: string): Event | null {
        if (this.annFile === null) {
            return null
        }
        return this.annFile.events.find((event) => event.name.toUpperCase() === name.toUpperCase()) ?? null
    }

    public hasEvent(name: string): boolean {
        return this.getEvent(name) !== null
    }

    public getAllEvents(): Event[] {
        assert(this.annFile !== null)
        return this.annFile.events
    }

    getRenderObject() {
        return this.sprite
    }

    async clone() {
        const clone = (await super.clone()) as Animo
        clone.isPlaying = this.isPlaying
        clone.currentFrame = this.currentFrame
        clone.currentEvent = this.currentEvent
        clone.annFile = this.annFile
        clone.textures = this.textures
        clone.sounds = this.sounds

        clone.fps = this.fps
        clone.positionX = this.positionX
        clone.positionOffsetX = this.positionOffsetX
        clone.positionY = this.positionY
        clone.positionOffsetY = this.positionOffsetY
        clone.anchorOffsetX = this.anchorOffsetX
        clone.anchorOffsetY = this.anchorOffsetY

        // Clones of an ANIMO without an animation stay empty too
        if (this.sprite === null) {
            clone.visibleWithoutSprite = this.visibleWithoutSprite
            return clone
        }

        await clone.initSprite()
        clone.sprite!.visible = this.sprite.visible
        clone.setPriority(this.priority)
        return clone
    }

    __getXRayInfo(): XRayInfo | null {
        if (this.buttonInteractArea) {
            return {
                type: 'button',
                bounds: this.buttonInteractArea.hitArea as Rectangle,
                color: this.buttonLogic.enabled ? 0x00ff00 : 0x0000ff,
                position: 'outside',
                visible: this.buttonLogic.state !== State.DISABLED,
            }
        } else if (this.sprite?.visible) {
            return {
                type: 'sprite',
                bounds: this.sprite.getBounds(),
                position: 'inside',
                visible: this.sprite.visible,
            }
        }
        return null
    }
}

import Foundation

/// Runs `codeburn recap`, which opens its page in the browser at once and fills
/// it while the history is read.
enum RecapLauncher {
    /// How long the page may take to open, and how long it can be loaded again after that.
    private static let opensWithin: Duration = .seconds(60)
    private static let stays: Duration = .seconds(60 * 60)

    /// Whether the page opened.
    static func open(
        _ process: Process = CodeburnCLI.makeProcess(subcommand: ["recap"]),
        children: ServeChildRegistry = .shared,
        onBuilt: @escaping @MainActor () -> Void
    ) async -> Bool {
        let output = Pipe()
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        do {
            try process.run()
        } catch {
            NSLog("CodeBurn: the recap did not start: \(error)")
            return false
        }
        // Ends with the app.
        children.add(process)
        // Not `FileHandle.bytes`: it reads all files of the app one after the
        // other, and this one says nothing for as long as the page is open.
        let chunks = AsyncStream<Data> { chunks in
            output.fileHandleForReading.readabilityHandler = { handle in
                let data = handle.availableData
                if data.isEmpty {
                    handle.readabilityHandler = nil
                    chunks.finish()
                } else {
                    chunks.yield(data)
                }
            }
        }
        return await withCheckedContinuation { opened in
            Task {
                var limit = end(process, after: opensWithin)
                var said = ""
                var isOpen = false, isBuilt = false
                for await chunk in chunks {
                    said += String(decoding: chunk, as: UTF8.self)
                    if !isOpen, said.contains("http://127.0.0.1:") {
                        isOpen = true
                        limit.cancel()
                        limit = end(process, after: stays)
                        opened.resume(returning: true)
                    }
                    if !isBuilt, said.contains("Ready.") {
                        isBuilt = true
                        await onBuilt()
                    }
                }
                limit.cancel()
                children.remove(process)
                if !isOpen { opened.resume(returning: false) }
            }
        }
    }

    private static func end(_ process: Process, after time: Duration) -> Task<Void, Error> {
        Task {
            try await Task.sleep(for: time)
            if process.isRunning { process.terminate() }
        }
    }
}

// First launch, or after blimpd refuses the token: scan the QR code `blimpd pair` shows, or paste its
// blimp:// link (ios/README.md says how). Both go through the same check and save.
import AVFoundation
import BlimpKit
import SwiftUI
import VisionKit

struct PairView: View {
    @Environment(Store.self) private var store
    @State private var text = ""
    @State private var error: String?
    @State private var busy = false
    @State private var scanning = false
    @FocusState private var linkFocused: Bool

    // No camera (the simulator) or no scanner on this iPhone: no Scan button. The camera can still be
    // undecided: isAvailable is false until it's allowed, so the button asks first (scan()).
    private var canScan: Bool {
        DataScannerViewController.isSupported
            && (DataScannerViewController.isAvailable || AVCaptureDevice.authorizationStatus(for: .video) == .notDetermined)
    }

    private var canConnect: Bool {
        !busy && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 0) {
                OpeningMark()
                    .padding(.bottom, 72)
                VStack(spacing: 16) {
                    Text("Connect to your server")
                        .font(.title2.bold())
                    Text(canScan
                         ? "Run `blimpd pair` on your server, then scan the QR code or paste the link."
                         : "Run `blimpd pair` on your server and paste the link below.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.bottom, 8)
                    if canScan {
                        Button {
                            Task { await scan() }
                        } label: {
                            Label("Scan QR code", systemImage: "qrcode.viewfinder")
                                .font(.headline)
                                .frame(maxWidth: .infinity, minHeight: 52)
                                .foregroundStyle(.black)
                                .background(.white, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .disabled(busy)
                        .accessibilityIdentifier("scanButton")
                    }
                    HStack(spacing: 8) {
                        TextField("Pairing link", text: $text,
                                  prompt: Text("Paste the blimp:// link").foregroundColor(.white.opacity(0.56)))
                            .focused($linkFocused)
                            .multilineTextAlignment(.leading)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .keyboardType(.URL)
                            .submitLabel(.go)
                            .onSubmit { if canConnect { Task { await connect() } } }
                            .accessibilityIdentifier("pairField")
                        Button {
                            Task { await connect() }
                        } label: {
                            Group {
                                if busy {
                                    ProgressView()
                                } else {
                                    Image(systemName: "arrow.right.circle.fill")
                                        .font(.system(size: 34))
                                }
                            }
                            .frame(width: 44, height: 44)
                            .contentShape(Circle())
                        }
                        .buttonStyle(.plain)
                        .disabled(!canConnect)
                        .accessibilityLabel("Connect")
                        .accessibilityIdentifier("connectButton")
                    }
                    .padding(.leading, 20)
                    .padding(.trailing, 4)
                    .padding(.vertical, 4)
                    .background {
                        Capsule().fill(.white.opacity(0.08))
                            .onTapGesture { linkFocused = true }
                            .accessibilityHidden(true)
                    }
                    .overlay { Capsule().strokeBorder(.white.opacity(0.15)).allowsHitTesting(false) }
                    if let message = error ?? (store.connection == .unauthorized ? "blimpd didn't accept the token" : nil) {
                        Text(message).font(.callout).foregroundStyle(.red)
                    }
                }
                .multilineTextAlignment(.center)
            }
            .frame(maxWidth: 360)
            .padding(.horizontal, 28)
            .padding(.vertical, 32)
            .frame(maxWidth: .infinity)
        }
        .defaultScrollAnchor(.center, for: .alignment)
        .scrollDismissesKeyboard(.interactively)
        .background { OpeningSky(horizon: 0.46) }
        .preferredColorScheme(.dark)
        .sheet(isPresented: $scanning) {
            NavigationStack {
                QRScanner { scanned in
                    scanning = false
                    text = scanned
                    Task { await connect() }
                }
                .ignoresSafeArea()
                .navigationTitle("Scan the code")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") { scanning = false }
                    }
                }
            }
        }
    }

    private func scan() async {
        error = nil
        if AVCaptureDevice.authorizationStatus(for: .video) == .notDetermined {
            _ = await AVCaptureDevice.requestAccess(for: .video)
        }
        if DataScannerViewController.isAvailable {
            scanning = true
        } else {
            error = "blimp can't use the camera. Allow it in Settings, or paste the link."
        }
    }

    private func connect() async {
        error = nil
        guard let link = ServerLink.parse(text) else {
            error = "That isn't a blimp link"
            return
        }
        busy = true
        defer { busy = false }
        do {
            try await store.pair(link)
        } catch APIError.unauthorized {
            error = "blimpd didn't accept the token"
        } catch APIError.server(let message) {
            error = message
        } catch is KeychainError {
            error = "Couldn't save the link on this iPhone"
        } catch {
            self.error = Store.words(for: error)
        }
    }
}

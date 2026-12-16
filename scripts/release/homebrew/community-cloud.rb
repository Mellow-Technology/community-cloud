# Written by scripts/release/homebrew.ts in Mellow-Technology/community-cloud
# when the installer is released. Change the template there, not this.
class CommunityCloud < Formula
  desc "Build and run a Kubernetes cloud of your own, on your own machines"
  homepage "https://github.com/Mellow-Technology/community-cloud"
  version "{{version}}"
  license "LGPL-3.0-or-later"

  on_macos do
    on_arm do
      url "{{url:macos-arm64}}"
      sha256 "{{sha256:macos-arm64}}"
    end
    on_intel do
      url "{{url:macos-x64}}"
      sha256 "{{sha256:macos-x64}}"
    end
  end

  on_linux do
    on_arm do
      url "{{url:linux-arm64}}"
      sha256 "{{sha256:linux-arm64}}"
    end
    on_intel do
      url "{{url:linux-x64}}"
      sha256 "{{sha256:linux-x64}}"
    end
  end

  def install
    bin.install Dir["community-cloud-*"].first => "community-cloud"
  end

  test do
    assert_equal version.to_s, shell_output("#{bin}/community-cloud --version").strip
    assert_match "embed://", shell_output("#{bin}/community-cloud list-embedded")
  end
end

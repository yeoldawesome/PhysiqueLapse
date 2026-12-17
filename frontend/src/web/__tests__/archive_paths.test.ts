import { describe, expect, it } from "vitest";
import { archivePhotoPath } from "../../lib/upload";

describe("photo ZIP entry paths", () => {
  it("cleans up odd paths instead of dropping the photo", () => {
    expect(archivePhotoPath("Album.zip", "/private/var/mobile/IMG_0001.HEIC")).toBe("Album/private/var/mobile/IMG_0001.HEIC");
    expect(archivePhotoPath("Album.zip", "C:\\Users\\me\\Pics\\a.jpg")).toBe("Album/Users/me/Pics/a.jpg");
    expect(archivePhotoPath("Album.zip", "../../etc/x.jpg")).toBe("Album/etc/x.jpg");
    expect(archivePhotoPath("Album.zip", "./Recents/IMG 2.JPG")).toBe("Album/Recents/IMG 2.JPG");
    expect(archivePhotoPath("Album.zip", ".hidden/IMG.jpg")).toBe("Album/_hidden/IMG.jpg");
    expect(archivePhotoPath("Album.zip", "Photos/😀 gym:pic?.jpg")).toBe("Album/Photos/_ gym_pic_.jpg");
    const long = archivePhotoPath("a.zip", `${"x".repeat(300)}.jpeg`)!;
    expect(long.endsWith(".jpeg") && long.split("/")[1].length).toBe(120);
    expect(archivePhotoPath("a.zip", `${"d/".repeat(800)}p.jpg`)!.length).toBeLessThanOrEqual(1024);
  });

  it("skips only macOS metadata and hidden files", () => {
    expect(archivePhotoPath("a.zip", "__MACOSX/Album/._IMG_0001.HEIC")).toBeNull();
    expect(archivePhotoPath("a.zip", "Album/._IMG_0001.HEIC")).toBeNull();
    expect(archivePhotoPath("a.zip", "Album/.thumb.jpg")).toBeNull();
  });
});

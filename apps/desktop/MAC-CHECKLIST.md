# Checks on a real Mac before a release

CI compiles the Mac app but nobody looks at it there. Do these steps with the `.dmg` of the release,
on a Mac that has never run this version. Each takes about a minute. The demo connection is enough,
except where a step says otherwise.

1. **Install and open.** The window shows the workbench within a few seconds. Its three buttons sit
   on the line of the app name in the sidebar, and nothing overlaps them.
2. **Menu in the language of the app.** Switch the language in the app. Every menu changes at once,
   without a restart. Quit and open again: the menu has that language from the first moment.
3. **Grey items.** On the first page File → Download and Delete are grey. Open Files, choose a file:
   both are black. Close the inspector: View says "Show Inspector".
4. **Shortcuts do one thing once.** In Files, outside any text field, press ⌘1 to ⌘4, ⌘B, ⌘L, ⌘K,
   ⌘, and ⌘F. Each acts once. Nothing opens and closes again at once.
5. **Keys in a text field edit text.** Choose a file, click into the filter field, type three words
   and press ⌘A, ⌘C, ⌘V, ⌘Z, ⌘↑ and ⌘⌫. Only the text changes. No dialog to delete the file opens.
6. **Keys in the list.** Choose a file and click its row. ⌘⌫ asks whether to delete it. Cancel. Open
   a folder: ⌘↑ goes up, ⌘[ back and ⌘] forward, one step each time.
7. **Quit while something runs.** Upload a file of a few GB to a real bucket and press ⌘Q. The app
   asks. "Keep Running": the upload goes on. ⌘Q again, "Quit Anyway": the app quits. Open it again:
   the change history shows the change as interrupted.
8. **Quit while nothing runs.** ⌘Q quits at once, without a question, and no `sagent` is left in
   Activity Monitor.
9. **Close the window.** During an upload click the red button. The window goes away, the upload goes
   on, and a click on the Dock icon brings the window back. In full screen it leaves full screen first.
10. **Dock icon.** During the upload of step 9 the icon has a progress bar, which goes away at the
    end. Let the agent propose a change: the icon shows 1. Confirm or reject it: the number goes away.
11. **Notification.** Start an upload that takes longer than 20 seconds and go to another app. macOS
    asks for permission the first time only now. At the end one notification comes, with the name of
    the change and the app's icon. A click on it opens the app. With the app in front none comes.
12. **Title.** Open two buckets in turn. Mission Control and the Window menu show the name of the
    bucket. The three buttons of the window have not moved, also after full screen and back and after
    switching between light and dark.
13. **Reopen where it was.** Open a folder two levels deep, quit, open again: the same folder shows,
    at the same window size and place.
14. **Right click and scroll bars.** A right click on empty space opens nothing. In a text field it
    opens the usual menu, without "Reload". With a trackpad the scroll bars are thin, lie over the
    content and fade away.
15. **Zoom.** ⌘+ and ⌘= make everything larger, ⌘- smaller, ⌘0 normal. At the smallest and the
    largest size the three buttons of the window cover nothing. The size is kept after a restart.
16. **System parts in Chinese.** With macOS in Chinese, File → Upload… opens a file chooser in
    Chinese. Click another app: the window looks inactive.

## Known limits

- Quit in the Dock menu, logging out and shutting down do not ask, even during a change. macOS asks
  an app through `applicationShouldTerminate`, for which tao 0.38 has no hook. The change then shows as
  interrupted, as after a crash. Nothing is lost that was already written.

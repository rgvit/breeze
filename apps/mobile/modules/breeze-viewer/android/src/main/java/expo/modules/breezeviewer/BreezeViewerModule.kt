package expo.modules.breezeviewer

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class BreezeViewerModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("BreezeViewer")
    View(BreezeViewerView::class) {
      Events("onMessage", "onFatal")
      AsyncFunction("sendMessage") { view: BreezeViewerView, payload: String ->
        view.sendMessage(payload)
      }
      AsyncFunction("close") { view: BreezeViewerView ->
        view.dispose()
      }
      OnViewDestroys { view: BreezeViewerView -> view.dispose() }
    }
  }
}

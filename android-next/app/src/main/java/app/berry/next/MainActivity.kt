package app.berry.next

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Modifier

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            val scope = rememberCoroutineScope()
            val model = remember {
                val prefs = applicationContext.getSharedPreferences("berry_next", MODE_PRIVATE)
                BerryAppModel(scope, prefs)
            }
            DisposableEffect(Unit) {
                onDispose { model.close() }
            }
            MaterialTheme {
                Surface(modifier = Modifier.fillMaxSize()) {
                    BerryApp(model)
                }
            }
        }
    }
}

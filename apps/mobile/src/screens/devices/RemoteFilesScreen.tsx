import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, AppState, FlatList, Pressable, Text, TextInput, View, StyleSheet } from 'react-native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useIsFocused } from '@react-navigation/native';
import { File, Directory, Paths } from 'expo-file-system';
import * as DocumentPicker from 'expo-document-picker';
import * as Sharing from 'expo-sharing';
import { randomUUID } from 'expo-crypto';
import type { SystemsStackParamList } from '../../navigation/MainNavigator';
import { onSessionGenerationChange, currentSessionGeneration } from '../../services/sessionGeneration';
import { listDrives, listFiles, makeDirectory, uploadFile, downloadFile, MAX_UPLOAD_BYTES, type Drive, type RemoteFile } from '../../services/remoteDesktop/files';
import { joinFilePath, parentFilePath, safeFileName } from '../../services/remoteDesktop/filePaths';

type Props = NativeStackScreenProps<SystemsStackParamList, 'SystemsRemoteFiles'>;

export function RemoteFilesScreen({ route }: Props) {
  const { deviceId, windows } = route.params;
  const focused = useIsFocused();
  const initial = windows ? 'C:\\' : '/';
  const [path, setPath] = useState(initial);
  const [draft, setDraft] = useState(initial);
  const [drives, setDrives] = useState<Drive[]>([]);
  const [files, setFiles] = useState<RemoteFile[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [folder, setFolder] = useState('');
  const active = useRef<AbortController | null>(null);
  const live = useRef(true);
  const owner = useRef(currentSessionGeneration());

  const cancel = useCallback(() => {
    active.current?.abort();
    active.current = null;
  }, []);
  const current = useCallback(() => live.current && owner.current === currentSessionGeneration(), []);
  const load = useCallback(async (nextPath: string) => {
    if (!current()) return;
    cancel();
    const controller = new AbortController();
    active.current = controller;
    setBusy(true); setNotice(''); setFiles([]);
    try {
      const reply = await listFiles(deviceId, nextPath, controller.signal);
      if (active.current !== controller || !current()) return;
      setPath(reply.path); setDraft(reply.path);
      setFiles(reply.data.sort((a, b) => Number(b.type === 'directory') - Number(a.type === 'directory') || a.name.localeCompare(b.name)));
    } catch (error) {
      if (active.current === controller && current()) setNotice(error instanceof Error ? error.message : 'Could not list files.');
    } finally {
      if (active.current === controller && current()) { active.current = null; setBusy(false); }
    }
  }, [cancel, current, deviceId]);
  useEffect(() => {
    live.current = true;
    const revoked = onSessionGenerationChange(() => { cancel(); setFiles([]); setDrives([]); setNotice('Authentication changed. Close this screen.'); });
    const state = AppState.addEventListener('change', next => {
      if (next !== 'active') { cancel(); setBusy(false); }
    });
    return () => { live.current = false; cancel(); revoked(); state.remove(); };
  }, [cancel]);
  useEffect(() => {
    if (!focused || !current()) { cancel(); return; }
    void load(initial);
    const controller = new AbortController();
    void listDrives(deviceId, controller.signal).then(result => { if (current() && !controller.signal.aborted) setDrives(result); }).catch(() => {});
    return () => { controller.abort(); cancel(); };
  }, [focused, initial, current, cancel, deviceId, load]);

  const action = async (work: (signal: AbortSignal) => Promise<void>, mutating: boolean) => {
    if (!current() || active.current) return;
    const controller = new AbortController();
    active.current = controller; setBusy(true); setNotice('');
    try {
      await work(controller.signal);
      if (current() && !controller.signal.aborted && mutating) await load(path);
    } catch (error) {
      if (current() && !controller.signal.aborted) {
        const details = error instanceof Error ? error.message : 'File action failed.';
        setNotice(mutating ? `${details} Verify the directory before retrying; the operation may have completed.` : details);
      }
    } finally {
      if (active.current === controller && current()) { active.current = null; setBusy(false); }
    }
  };
  const pickUpload = async () => {
    const chosen = await DocumentPicker.getDocumentAsync({ copyToCacheDirectory: true, multiple: false });
    if (!current() || chosen.canceled || !chosen.assets[0]) return;
    const selected = chosen.assets[0];
    const source = new File(selected.uri);
    if (!safeFileName(selected.name) || source.size > MAX_UPLOAD_BYTES) {
      setNotice('Invalid name, or file exceeds the 4 MB upload limit.'); return;
    }
    const target = joinFilePath(path, selected.name);
    Alert.alert('Upload to remote PC?', `${target}\nAn existing file may be overwritten.`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Upload', onPress: () => void action(async signal => {
        const content = await source.base64();
        if (signal.aborted || !current()) throw new Error('Upload cancelled.');
        await uploadFile(deviceId, target, content, signal);
      }, true) },
    ]);
  };
  const download = (entry: RemoteFile) => void action(async signal => {
    if (!safeFileName(entry.name)) throw new Error('The file name is invalid for a local download.');
    if (!await Sharing.isAvailableAsync()) throw new Error('Sharing is unavailable.');
    const bytes = await downloadFile(deviceId, entry, signal);
    if (!current() || signal.aborted) throw new Error('Download cancelled.');
    const directory = new Directory(Paths.cache, 'breeze-remote-files', randomUUID());
    directory.create({ intermediates: true, idempotent: true });
    const file = new File(directory, entry.name);
    file.create();
    try {
      file.write(bytes);
      await Sharing.shareAsync(file.uri, { dialogTitle: entry.name });
    } finally {
      // Explicit one-off share, not a permanent client-documents cache.
      try { directory.delete(); } catch { /* OS may still own the shared descriptor */ }
    }
  }, false);

  const button = (label: string, press: () => void, disabled = busy) => (
    <Pressable accessibilityRole="button" disabled={disabled} onPress={press}
      style={[styles.button, disabled && styles.disabled]}><Text style={styles.text}>{label}</Text></Pressable>
  );
  return (
    <View style={styles.container}>
      <View style={styles.row}>
        {button('Up', () => void load(parentFilePath(path)))}
        {button('Refresh', () => void load(path))}
        {button('Upload', () => void pickUpload().catch(() => setNotice('Could not select a file.')))}
      </View>
      {!!drives.length && <View style={styles.row}>{drives.map(d => (
        <Pressable accessibilityRole="button" key={d.mountPoint} disabled={busy} onPress={() => void load(d.mountPoint)} style={styles.button}>
          <Text style={styles.text}>{d.label || d.letter || d.mountPoint}</Text>
        </Pressable>
      ))}</View>}
      <View style={styles.row}>
        <TextInput accessibilityLabel="Remote directory" style={styles.input} value={draft} onChangeText={setDraft}
          autoCapitalize="none" autoCorrect={false} editable={!busy} onSubmitEditing={() => void load(draft)} />
        {button('Go', () => void load(draft), busy || !draft.trim())}
      </View>
      <View style={styles.row}>
        <TextInput accessibilityLabel="New folder name" placeholder="New folder name" placeholderTextColor="#aebdcc" style={styles.input}
          value={folder} onChangeText={setFolder} editable={!busy} />
        {button('Create', () => {
          const name = folder;
          void action(async signal => { await makeDirectory(deviceId, joinFilePath(path, name), signal); setFolder(''); }, true);
        }, busy || !safeFileName(folder))}
      </View>
      <Text style={styles.muted}>Tap a folder to open it; tap a file to download/share. Downloads ≤1 MB; uploads ≤4 MB.</Text>
      {!!notice && <Text accessibilityRole="alert" style={styles.notice}>{notice}</Text>}
      {busy && <ActivityIndicator color="#8bbcff" />}
      <FlatList
        data={files}
        keyExtractor={(file) => file.path}
        renderItem={({ item }) => (
          <Pressable accessibilityRole="button" disabled={busy} onPress={() => item.type === 'directory' ? void load(item.path) : download(item)} style={styles.entry}>
            <Text style={styles.text}>{item.type === 'directory' ? '📁' : '📄'} {item.name}</Text>
            <Text style={styles.muted}>{item.type === 'file' && item.size !== undefined ? `${Math.round(item.size / 1024)} KB` : '›'}</Text>
          </Pressable>
        )}
        ListEmptyComponent={!busy ? <Text style={styles.muted}>No entries displayed.</Text> : null}
      />
    </View>
  );
}
const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#101418', padding: 12, gap: 8 },
  row: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 },
  input: { minWidth: 120, flex: 1, minHeight: 44, paddingHorizontal: 10, color: '#f4f7fc', borderColor: '#506477', borderRadius: 7, borderWidth: 1 },
  button: { backgroundColor: '#283542', minHeight: 44, justifyContent: 'center', borderRadius: 7, paddingHorizontal: 12 },
  disabled: { opacity: 0.45 },
  entry: { minHeight: 54, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: 8, borderBottomWidth: 1, borderBottomColor: '#394659' },
  text: { color: '#f4f7fc', fontSize: 15, flexShrink: 1 },
  muted: { color: '#aebdcc', fontSize: 12, paddingVertical: 4 },
  notice: { color: '#ffcf90', fontSize: 14 },
});

import React, { useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, Modal, Pressable, ScrollView } from 'react-native';

// meters
export const RADIUS_OPTIONS = [
  50, 100, 150, 200, 300, 500, 750,
  1000, 2000, 3000, 4000, 5000, 10000, 20000, 30000,
];

// 750 -> "750 m", 2000 -> "2 km"
export const fmtRadius = (m: number) => (m >= 1000 ? `${m / 1000} km` : `${m} m`);

type Props = { value: number; onChange: (v: number) => void };

export default function RadiusDropdown({ value, onChange }: Props) {
  const [open, setOpen] = useState(false);

  return (
    <View>
      <TouchableOpacity style={s.button} onPress={() => setOpen(true)}>
        <Text style={s.buttonText}>{fmtRadius(value)}  ▾</Text>
      </TouchableOpacity>

      <Modal visible={open} transparent animationType="fade" onRequestClose={() => setOpen(false)}>
        <Pressable style={s.overlay} onPress={() => setOpen(false)}>
          <Pressable style={s.list} onPress={() => {}}>
            <Text style={s.title}>Alarm distance</Text>
            <ScrollView style={s.scroll} showsVerticalScrollIndicator>
              {RADIUS_OPTIONS.map((m) => (
                <TouchableOpacity
                  key={m}
                  style={s.option}
                  onPress={() => { onChange(m); setOpen(false); }}
                >
                  <Text style={[s.optionText, m === value && s.active]}>{fmtRadius(m)}</Text>
                </TouchableOpacity>
              ))}
            </ScrollView>
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
}

const s = StyleSheet.create({
  button: { backgroundColor: '#f1f3f4', paddingHorizontal: 16, paddingVertical: 14, borderRadius: 12 },
  buttonText: { fontSize: 16, color: '#000' },
  overlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.4)', justifyContent: 'center', alignItems: 'center' },
  list: { backgroundColor: '#fff', borderRadius: 16, paddingVertical: 8, width: 220, elevation: 10 },
  scroll: { maxHeight: 360 },
  title: { fontSize: 14, color: '#777', paddingHorizontal: 20, paddingVertical: 8 },
  option: { paddingVertical: 12, paddingHorizontal: 20 },
  optionText: { fontSize: 17, color: '#222' },
  active: { fontWeight: 'bold', color: '#1a73e8' },
});
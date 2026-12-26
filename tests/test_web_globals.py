"""网页那几个脚本共用一个全局作用域：两个文件里有同名函数，后载入的会悄悄盖掉前面的，不报错。
say.js 的 sayEl（输入框）盖掉了 app.js 的 sayEl（一句台词），分镜表的台词列全变成了输入框。"""
import os
import re
import unittest

APP = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "web", "app")
TOP = re.compile(r"^(?:(?:async\s+)?function\s*\*?\s*|(?:const|let|var|class)\s+)([\w$]+)", re.M)


class Globals(unittest.TestCase):
    def test_no_two_scripts_define_the_same_name(self):
        with open(os.path.join(APP, "index.html"), encoding="utf-8") as f:
            files = re.findall(r'<script src="/([\w.-]+\.js)', f.read())
        self.assertGreaterEqual(len(files), 4)
        seen, dup = {}, []
        for name in files:
            with open(os.path.join(APP, name), encoding="utf-8") as f:
                for x in TOP.findall(f.read()):
                    if x in seen:
                        dup.append(f"{x}：{seen[x]} 和 {name}")
                    seen[x] = name
        self.assertGreater(len(seen), 100)
        self.assertEqual(dup, [])


if __name__ == "__main__":
    unittest.main()

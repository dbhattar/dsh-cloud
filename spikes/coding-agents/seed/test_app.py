import unittest
from app import connect, find_user


class FindUser(unittest.TestCase):
    def test_finds_a_user(self):
        self.assertEqual(find_user(connect(), "alice"), [(1, "alice")])

    def test_injection_returns_nothing(self):
        self.assertEqual(find_user(connect(), "x' or '1'='1"), [])


if __name__ == "__main__":
    unittest.main()

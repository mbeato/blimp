import unittest
from flight import arrival


class FlightTest(unittest.TestCase):
    def test_morning(self):
        self.assertEqual(arrival("06:15", 50), "07:05")

    def test_midnight(self):
        self.assertEqual(arrival("23:45", 40), "00:25")
